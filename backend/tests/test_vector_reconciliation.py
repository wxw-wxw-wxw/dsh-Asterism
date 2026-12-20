import os
import subprocess
import sys
from dataclasses import replace
from json import loads
from pathlib import Path
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest

from app.models.event_vector_job import EventVectorJob
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.services.engineering import EngineeringService
from app.services.vector_reconciliation import reconcile_vector_index
from app.services.vector_store import bind_vector_store
from tests.test_engineering import append, batch, event, event_url, project, seal
from tests.test_vector_embedding import FixtureEncoder, archived_event, claim_job, sessions
from tests.test_vector_indexing import coordinates, index, run_job, source_identity


def test_real_reconciliation_reports_both_directions_and_leaves_stores_untouched(client, tmp_path, sessions, index):
    owner = project(client, tmp_path)
    project_id = owner["id"]

    def archive(seq, *, ready):
        episode = event(client, owner)
        append(client, owner, episode, batch(owner, seq=seq))
        assert seal(client, owner, episode).status_code == 200
        claim = claim_job(sessions, project_id)
        if ready:
            run_job(sessions, index, claim, FixtureEncoder())
        else:
            index.upsert(*coordinates(claim), [1, 0])
        return episode, claim

    released, intact = archive(1, ready=True)
    assert client.post(event_url(owner, released) + "/release").status_code == 200
    _, missing = archive(2, ready=True)
    index.delete(*coordinates(missing))
    _, mismatched = archive(3, ready=True)
    index.upsert(*coordinates(mismatched), [1, 0], source=replace(source_identity(mismatched), input_sha256="0" * 64))
    _, pending = archive(4, ready=False)
    deleted, queued_cleanup = archive(5, ready=True)
    assert client.delete(event_url(owner, deleted)).status_code == 204
    orphan = uuid4()
    untracked = UUID(event(client, owner)["id"])
    project_uuid, space, _ = coordinates(intact)
    for event_id in (orphan, untracked):
        index.upsert(project_uuid, space, event_id, [1, 0])

    report = reconcile_vector_index(sessions, index)

    assert report.failures == ()
    assert {(difference.kind, difference.target.event_id) for difference in report.differences} == {
        ("orphan", orphan), ("untracked", untracked), ("missing", UUID(missing.event_id)),
        ("mismatch", UUID(mismatched.event_id)),
    }
    assert all(difference.target.project_id == project_uuid and difference.target.space == space
               for difference in report.differences)
    assert index.contains(project_uuid, space, orphan)
    assert not index.contains(*coordinates(missing))
    assert index.contains(*coordinates(queued_cleanup))
    with sessions() as session:
        repository = EngineeringRepository(session)
        assert repository.next_vector_cleanup_task(project_id).event_id == queued_cleanup.event_id
        assert session.get(EventVectorJob, missing.job_id).state == "ready"
        assert session.get(EventVectorJob, pending.job_id).state == "pending"


@pytest.mark.parametrize("failure_stage", ["chroma_inventory", "collection", "target_read", "pairing"])
def test_read_failures_are_never_reported_as_absence(archived_event, sessions, failure_stage):
    owner, _ = archived_event
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    with sessions() as session:
        bind_vector_store(session, index)
    claim = claim_job(sessions, owner["id"])
    with sessions() as session:
        EngineeringService(EngineeringRepository(session)).complete_vector_job(claim)

    project_id, space, _ = coordinates(claim)
    index.event_collections.return_value = [("mh-events-test", (project_id, space))]
    index.event_ids.return_value = []
    index.input_status.return_value = "missing"
    error = RuntimeError("raw failure text to omit")
    if failure_stage == "chroma_inventory":
        index.event_collections.side_effect = error
    elif failure_stage == "collection":
        index.event_ids.side_effect = error
    elif failure_stage == "target_read":
        index.input_status.side_effect = error
    else:
        index.store_id.return_value = uuid4()

    report = reconcile_vector_index(sessions, index)

    assert report.differences == ()
    assert len(report.failures) == 1
    expected_stage = "chroma_inventory" if failure_stage == "collection" else failure_stage
    assert report.failures[0].stage == expected_stage
    assert report.failures[0].code == ("store_mismatch" if failure_stage == "pairing" else "RuntimeError")
    if failure_stage != "target_read":
        index.input_status.assert_not_called()


def test_invalid_managed_collection_is_reported_but_unrelated_namespace_is_ignored(index, sessions):
    index._client.create_collection("mh-events-invalid", embedding_function=None)
    index._client.create_collection("unrelated-collection", embedding_function=None)
    report = reconcile_vector_index(sessions, index)
    assert report.differences == ()
    assert [(failure.collection, failure.code) for failure in report.failures] == [
        ("mh-events-invalid", "invalid_collection"),
    ]


def test_reconciliation_rechecks_addresses_changed_after_inventory(client, archived_event, sessions):
    owner, episode = archived_event
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    with sessions() as session:
        bind_vector_store(session, index)
    claim = claim_job(sessions, owner["id"])
    with sessions() as session:
        EngineeringService(EngineeringRepository(session)).complete_vector_job(claim)
    project_id, space, event_id = coordinates(claim)
    removed_vector_id = uuid4()
    index.event_collections.return_value = [("mh-events-test", (project_id, space))]
    index.contains.return_value = False

    def inventory(*_):
        assert client.delete(event_url(owner, episode)).status_code == 204
        return [event_id, removed_vector_id]

    index.event_ids.side_effect = inventory
    report = reconcile_vector_index(sessions, index)
    assert report.differences == report.failures == ()
    index.input_status.assert_not_called()
    index.contains.assert_called_once_with(project_id, space, removed_vector_id)


def test_cli_requires_explicit_opt_in_to_queue_an_orphan_and_keeps_the_vector(tmp_path):
    pytest.importorskip("chromadb")
    environment = {**os.environ, "MEMORYHUB_DATABASE_URL": f"sqlite:///{(tmp_path / 'memory.db').as_posix()}",
                   "MEMORYHUB_CHROMA_PATH": str(tmp_path / "chroma")}
    backend = Path(__file__).resolve().parents[1]

    def run(*args):
        result = subprocess.run([sys.executable, *args], cwd=backend, env=environment,
                                capture_output=True, text=True, timeout=45)
        assert result.returncode == 0, result.stderr
        return result.stdout

    run("-c", """
from uuid import UUID
from app.config import chroma_directory
from app.database import SessionLocal, init_db
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services.vector_store import bind_vector_store
init_db()
index = ChromaEventIndex(chroma_directory())
with SessionLocal() as session:
    bind_vector_store(session, index)
index.upsert(UUID(int=1), EmbeddingSpace('fixture@1', 2), UUID(int=2), [1, 0])
""")
    first = loads(run("-m", "app.reconcile_vector_store"))
    assert first == loads(run("-m", "app.reconcile_vector_store"))
    assert first["failures"] == []
    assert [difference["kind"] for difference in first["differences"]] == ["orphan"]
    assert "orphan_cleanup" not in first
    opted_in = loads(run("-m", "app.reconcile_vector_store", "--enqueue-orphans"))
    assert [result["status"] for result in opted_in["orphan_cleanup"]] == ["queued"]
    run("-c", """
from uuid import UUID
from app.config import chroma_directory
from app.database import SessionLocal
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
with SessionLocal() as session:
    task = EngineeringRepository(session).next_vector_cleanup_task(str(UUID(int=1)))
    assert task.event_id == str(UUID(int=2))
index = ChromaEventIndex(chroma_directory())
assert index.contains(UUID(int=1), EmbeddingSpace('fixture@1', 2), UUID(int=2))
""")
