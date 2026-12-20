import os
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from sqlite3 import OperationalError, connect
from uuid import UUID, uuid4

import pytest
from sqlalchemy import create_engine, event as sqlalchemy_event
from sqlalchemy.orm import sessionmaker

from app.database import Base, configure_sqlite_foreign_keys
from app.models.event_vector_job import EventVectorJob, EventVectorJobClaim
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace, VectorInputIdentity
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, RecordBatch
from app.services import engineering
from app.services.engineering import EngineeringConflictError, EngineeringService
from app.services.vector_embedding import FastEmbedEncoder, VectorJobEmbeddingExecutor
from app.services.vector_indexing import VectorIndexingError, VectorJobIndexer
from app.services.vector_store import bind_vector_store
from tests.test_engineering import SUMMARY, batch, event_url
from tests.test_event_vector_job_claims import LEASE, START
from tests.test_vector_embedding import FixtureEncoder, archived_event, claim_job, sessions


@pytest.fixture
def index(tmp_path, sessions):
    pytest.importorskip("chromadb")
    index = ChromaEventIndex(tmp_path / "chroma")
    with sessions() as session:
        bind_vector_store(session, index, confirm_original=True)
    return index


def coordinates(claim):
    return UUID(claim.project_id), claim.space, UUID(claim.event_id)


def source_identity(claim):
    return VectorInputIdentity(claim.input_format, claim.input_sha256)


def run_job(sessions, index, claim, encoder):
    VectorJobIndexer(sessions, index, VectorJobEmbeddingExecutor(sessions, encoder)).execute(claim)


def test_real_index_stores_body_free_provenance_and_finishes_released_event(client, archived_event, sessions, index):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    url = event_url(owner, episode)
    assert client.post(url + "/release").status_code == 200
    encoder = FixtureEncoder()
    run_job(sessions, index, claim, encoder)

    assert len(encoder.inputs) == 1
    project_id, space, event_id = coordinates(claim)
    source = source_identity(claim)
    assert index.matches_input(project_id, space, event_id, source)
    assert not index.matches_input(uuid4(), space, event_id, source)
    assert not index.matches_input(project_id, EmbeddingSpace("other-model", 2), event_id, source)
    assert not index.matches_input(project_id, space, event_id, replace(source, input_format="other-format"))
    collection = index._collection(project_id, space)
    record = collection.get(ids=[str(event_id)], include=["documents", "metadatas"])
    assert record["documents"] == [None]
    assert record["metadatas"] == [source.metadata()]
    assert client.get(url + "/vector-index").json()["state"] == "ready"
    with sessions() as session:
        assert session.get(EventVectorJobClaim, claim.job_id) is None


def test_mismatched_fingerprint_and_untracked_write_cannot_supply_ready_evidence(archived_event, sessions, index):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    coords, source = coordinates(claim), source_identity(claim)
    index.upsert(*coords, [1, 0], source=source)
    assert index.matches_input(*coords, source)
    index.upsert(*coords, [1, 0])
    assert not index.matches_input(*coords, source)
    index.upsert(*coords, [1, 0], source=replace(source, input_sha256="0" * 64))

    encoder = FixtureEncoder()
    run_job(sessions, index, claim, encoder)
    assert len(encoder.inputs) == 1
    assert index.matches_input(*coords, source)
    assert index._collection(*coords[:2]).count() == 1


@pytest.mark.parametrize(("outcome", "error"), [
    ("committed_with_error", None),
    ("failed", ("chroma_write", "upsert_failed")),
    ("missing", ("chroma_verify", "readback_mismatch")),
])
def test_outcome_depends_on_readback_after_upsert(archived_event, sessions, index, monkeypatch, outcome, error):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    upsert = index.upsert

    def injected_upsert(*args, **kwargs):
        if outcome == "committed_with_error":
            upsert(*args, **kwargs)
        if outcome != "missing":
            raise RuntimeError("private error from index")

    monkeypatch.setattr(index, "upsert", injected_upsert)
    if error is None:
        run_job(sessions, index, claim, FixtureEncoder())
    else:
        with pytest.raises(VectorIndexingError) as raised:
            run_job(sessions, index, claim, FixtureEncoder())
        assert (raised.value.stage, raised.value.code) == error
        assert "private error" not in str(raised.value)
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert job.state == ("ready" if error is None else "failed")
        assert (job.last_error_stage, job.last_error_code) == (error or (None, None))
        assert session.get(EventVectorJobClaim, claim.job_id) is None


def test_readback_failure_preserves_retry_and_recovers_without_reembedding(archived_event, sessions, index, monkeypatch):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()
    match = index.matches_input
    reads = 0

    def fail_after_write(*args):
        nonlocal reads
        reads += 1
        if reads == 2:
            raise RuntimeError("read result lost")
        return match(*args)

    monkeypatch.setattr(index, "matches_input", fail_after_write)
    with pytest.raises(VectorIndexingError, match="chroma_verify/read_failed"):
        run_job(sessions, index, claim, encoder)
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert (job.state, job.last_error_code) == ("pending", "read_failed")
        assert session.get(EventVectorJobClaim, claim.job_id).token == claim.token
    assert match(*coordinates(claim), source_identity(claim))

    run_job(sessions, index, claim, encoder)
    assert len(encoder.inputs) == 1
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert (job.state, job.last_error_code) == ("ready", "read_failed")
        assert session.get(EventVectorJobClaim, claim.job_id) is None


def test_initial_read_failure_prevents_embedding_and_write(archived_event, sessions, index, monkeypatch):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()

    def unavailable(*_):
        raise RuntimeError("index unavailable")

    monkeypatch.setattr(index, "matches_input", unavailable)
    with pytest.raises(VectorIndexingError, match="chroma_verify/read_failed"):
        run_job(sessions, index, claim, encoder)
    assert encoder.inputs == []
    assert index._collection(*coordinates(claim)[:2]) is None


def test_finalization_rollback_keeps_chroma_and_new_lease_recovers_it(archived_event, sessions, index, monkeypatch):
    owner, _ = archived_event
    monkeypatch.setattr(engineering, "utc_now", lambda: START)
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()

    def fail_ready_flush(session, _):
        if any(isinstance(job, EventVectorJob) and job.state == "ready" for job in session.dirty):
            raise RuntimeError("forced finalization rollback")

    sqlalchemy_event.listen(sessions, "after_flush", fail_ready_flush)
    try:
        with pytest.raises(RuntimeError, match="forced finalization rollback"):
            run_job(sessions, index, claim, encoder)
    finally:
        sqlalchemy_event.remove(sessions, "after_flush", fail_ready_flush)
    assert index.matches_input(*coordinates(claim), source_identity(claim))
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id).state == "pending"
        assert session.get(EventVectorJobClaim, claim.job_id).token == claim.token

    monkeypatch.setattr(engineering, "utc_now", lambda: START + LEASE)
    new_claim = claim_job(sessions, owner["id"])
    assert new_claim.token != claim.token
    with pytest.raises(EngineeringConflictError, match="no longer current"):
        run_job(sessions, index, claim, encoder)
    run_job(sessions, index, new_claim, encoder)
    assert len(encoder.inputs) == 1
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id).state == "ready"


def test_delete_after_embedding_prevents_chroma_write(client, archived_event, sessions, index, monkeypatch):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    executor = VectorJobEmbeddingExecutor(sessions, FixtureEncoder())
    execute = executor.execute

    def delete_after_inference(current):
        vector = execute(current)
        assert client.delete(event_url(owner, episode)).status_code == 204
        return vector

    monkeypatch.setattr(executor, "execute", delete_after_inference)
    with pytest.raises(EngineeringConflictError, match="no longer available"):
        VectorJobIndexer(sessions, index, executor).execute(claim)
    assert index._collection(*coordinates(claim)[:2]) is None


def test_sqlite_reserves_writer_during_chroma_upsert_and_releases_it_for_inference(index, tmp_path, monkeypatch):
    database_path = tmp_path / "events.db"
    engine = create_engine(f"sqlite:///{database_path.as_posix()}")
    configure_sqlite_foreign_keys(engine)
    Base.metadata.create_all(engine)
    files = sessionmaker(bind=engine, autoflush=False)
    root = tmp_path / "project"
    root.mkdir()
    try:
        with files() as session:
            bind_vector_store(session, index)
            service = EngineeringService(EngineeringRepository(session))
            owner = service.create_project(ProjectCreate(name="Owner", root_path=str(root), capture_enabled=True))
            project_id = owner.id
            event_id = service.create_event(project_id, EventCreate(title="Archived event")).id
            service.append_records(project_id, event_id, RecordBatch.model_validate(batch({"root_path": str(root)})))
            service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
        claim = claim_job(files, project_id)
        upsert = index.upsert

        def assert_reservation(*args, **kwargs):
            with closing(connect(database_path, timeout=0)) as other:
                with pytest.raises(OperationalError, match="locked"):
                    other.execute("BEGIN IMMEDIATE")
            upsert(*args, **kwargs)

        def embed(_):
            with closing(connect(database_path, timeout=0)) as other:
                other.execute("BEGIN IMMEDIATE")
            return [3, 4]

        monkeypatch.setattr(index, "upsert", assert_reservation)
        run_job(files, index, claim, FixtureEncoder(embed))
        with files() as session:
            assert session.get(EventVectorJob, claim.job_id).state == "ready"
    finally:
        engine.dispose()


def test_local_model_to_chroma_end_to_end(archived_event, sessions, index, monkeypatch):
    snapshot = os.getenv("MEMORYHUB_TEST_FASTEMBED_MODEL_DIR")
    if not snapshot:
        pytest.skip("Set MEMORYHUB_TEST_FASTEMBED_MODEL_DIR to the local BGE model snapshot.")
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    directory = Path(snapshot)
    encoder = FastEmbedEncoder(model_name="BAAI/bge-small-zh-v1.5", revision=directory.name, model_directory=directory)
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"], encoder.space)
    run_job(sessions, index, claim, encoder)
    assert index.matches_input(*coordinates(claim), source_identity(claim))
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id).state == "ready"
