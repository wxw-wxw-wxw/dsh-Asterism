import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import main
from app.models.event_vector_job import EventVectorJob
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services import vector_indexing_worker, vector_reconciliation_worker
from app.services.engineering import EngineeringService
from app.services.vector_indexing_worker import run_vector_indexing
from app.services.vector_reconciliation import (
    VectorAddress, VectorDifference, VectorReadFailure, VectorReconciliationReport, reconcile_vector_index,
    requeue_index_repairs, retry_failed_index_job,
)
from app.services.vector_store import bind_vector_store
from tests.test_engineering import append, event, event_url, project, seal
from tests.test_event_vector_job_claims import SPACE
from tests.test_vector_cleanup_worker import file_sessions
from tests.test_vector_embedding import FixtureEncoder, archived_event, claim_job, sessions
from tests.test_vector_indexing import coordinates, index, run_job, source_identity


@pytest.mark.parametrize("damage", ["missing", "mismatch"])
def test_ready_damage_requeues_the_same_job_and_worker_repairs_it(client, archived_event, sessions, index, damage, monkeypatch):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()
    run_job(sessions, index, claim, encoder)
    if damage == "missing":
        index.delete(*coordinates(claim))
    else:
        index.upsert(*coordinates(claim), [0, 1])
    assert client.post(event_url(owner, episode) + "/release").status_code == 200

    report = reconcile_vector_index(sessions, index)
    assert [item.kind for item in report.differences] == [damage]
    result, = requeue_index_repairs(sessions, index, report)
    assert (result.status, result.code) == ("queued", f"index_{damage}")
    assert requeue_index_repairs(sessions, index, report)[0].status == "job_not_ready"

    stop = Event()
    monkeypatch.setattr(stop, "wait", lambda _: stop.set())
    run_vector_indexing(sessions, index, encoder, stop)

    assert index.matches_input(*coordinates(claim), source_identity(claim))
    assert len(encoder.inputs) == 2
    with sessions() as session:
        job, = session.scalars(select(EventVectorJob))
        assert (job.id, job.input_sha256, job.state, job.last_error_code) == (
            claim.job_id, claim.input_sha256, "ready", f"index_{damage}",
        )


@pytest.mark.parametrize(("mode", "expected"), [
    ("restored", "vector_matches"), ("collection_missing", "collection_review"),
    ("unreadable", "failed"), ("deleted", "source_unavailable"),
])
def test_requeue_rechecks_current_state(client, archived_event, sessions, mode, expected):
    owner, episode = archived_event
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    index.has_event_collection.return_value = mode != "collection_missing"
    index.input_status.return_value = "match"
    with sessions() as session:
        bind_vector_store(session, index)
    claim = claim_job(sessions, owner["id"])
    with sessions() as session:
        EngineeringService(EngineeringRepository(session)).complete_vector_job(claim)
    if mode == "unreadable":
        index.input_status.side_effect = RuntimeError("private Chroma path")
    if mode == "deleted":
        assert client.delete(event_url(owner, episode)).status_code == 204
    target = VectorAddress(UUID(claim.project_id), UUID(claim.event_id), claim.space)
    report = VectorReconciliationReport(differences=(VectorDifference("missing", target),))
    assert requeue_index_repairs(sessions, index, report)[0].status == expected
    if mode == "collection_missing":
        index.input_status.assert_not_called()
        index.input_status.return_value = "missing"
        assert requeue_index_repairs(sessions, index, report, allow_missing_collection=True)[0].status == "queued"
    elif mode != "deleted":
        with sessions() as session:
            assert session.get(EventVectorJob, claim.job_id).state == "ready"


def test_daily_schedule_survives_new_sessions_and_reserves_once(sessions, monkeypatch):
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    with sessions() as session:
        bind_vector_store(session, index)
    start = datetime(2026, 11, 12, tzinfo=timezone.utc)
    monkeypatch.setattr(vector_reconciliation_worker, "utc_now", lambda: start)
    reserve = vector_reconciliation_worker.reserve_daily_scan
    assert reserve(sessions, index) == 86400
    monkeypatch.setattr(vector_reconciliation_worker, "utc_now", lambda: start + timedelta(hours=23))
    assert reserve(sessions, index) == 3600
    monkeypatch.setattr(vector_reconciliation_worker, "utc_now", lambda: start + timedelta(days=1))
    assert reserve(sessions, index) == 0
    assert reserve(sessions, index) == 86400


def test_explicit_retry_preserves_last_error_and_model_binding(archived_event, sessions):
    owner, _ = archived_event
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    with sessions() as session:
        bind_vector_store(session, index)
    first = claim_job(sessions, owner["id"])
    with sessions() as session:
        service = EngineeringService(EngineeringRepository(session))
        service.record_vector_job_failure(first.project_id, first.job_id, stage="embedding",
                                          code="encoding_failed", claim_token=first.token)

    assert retry_failed_index_job(sessions, index, UUID(first.job_id)) == "queued"
    assert retry_failed_index_job(sessions, index, UUID(first.job_id)) == "job_unavailable"
    second = claim_job(sessions, owner["id"])
    assert second.job_id == first.job_id and second.token != first.token and second.space == first.space
    with sessions() as session:
        job = session.get(EventVectorJob, first.job_id)
        assert (job.last_error_stage, job.last_error_code) == ("embedding", "encoding_failed")


@pytest.mark.parametrize("read_error", [False, True])
def test_daily_repair_defers_collection_wide_differences_and_failed_scans(monkeypatch, read_error):
    shared = uuid4()
    differences = (
        VectorDifference("missing", VectorAddress(shared, uuid4(), SPACE)),
        VectorDifference("mismatch", VectorAddress(shared, uuid4(), SPACE)),
        VectorDifference("orphan", VectorAddress(uuid4(), uuid4(), SPACE)),
    )
    failures = (VectorReadFailure("chroma_inventory", "invalid_collection"),) if read_error else ()
    report = VectorReconciliationReport(differences, failures)
    cleanup, requeue = Mock(return_value=()), Mock(return_value=())
    monkeypatch.setattr(vector_reconciliation_worker, "reconcile_vector_index", Mock(return_value=report))
    monkeypatch.setattr(vector_reconciliation_worker, "enqueue_orphan_cleanup", cleanup)
    monkeypatch.setattr(vector_reconciliation_worker, "requeue_index_repairs", requeue)
    sessions, index = Mock(), Mock()

    vector_reconciliation_worker.reconcile_daily(sessions, index, Event())

    if read_error:
        cleanup.assert_not_called()
        requeue.assert_not_called()
    else:
        isolated = VectorReconciliationReport(differences=(differences[-1],))
        cleanup.assert_called_once_with(sessions, index, isolated)
        requeue.assert_called_once_with(sessions, index, isolated)


def test_opt_in_local_model_indexes_an_event_through_service_lifespan(file_sessions, tmp_path, monkeypatch):
    pytest.importorskip("chromadb")
    snapshot = os.getenv("MEMORYHUB_TEST_FASTEMBED_MODEL_DIR")
    if not snapshot:
        pytest.skip("Set MEMORYHUB_TEST_FASTEMBED_MODEL_DIR to a local BGE model snapshot.")
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    directory = Path(snapshot)
    model = "BAAI/bge-small-zh-v1.5"
    monkeypatch.setenv("MEMORYHUB_EMBEDDING_MODEL", model)
    monkeypatch.setenv("MEMORYHUB_EMBEDDING_REVISION", directory.name)
    monkeypatch.setenv("MEMORYHUB_EMBEDDING_MODEL_DIR", str(directory))
    monkeypatch.setattr(main, "chroma_directory", lambda: tmp_path / "chroma")
    monkeypatch.setattr(vector_indexing_worker, "POLL_SECONDS", 0.02)

    with TestClient(main.app) as client:
        owner = project(client, tmp_path)
        episode = event(client, owner)
        append(client, owner, episode)
        assert seal(client, owner, episode).status_code == 200
        status_url = event_url(owner, episode) + "/vector-index"
        deadline = monotonic() + 15
        while monotonic() < deadline and client.get(status_url).json()["state"] == "pending":
            sleep(0.05)
        assert client.get(status_url).json()["state"] == "ready"
        space = EmbeddingSpace(f"fastembed:{model}@{directory.name}:title-summary-v1", 512)
        assert main.app.state.vector_index.contains(UUID(owner["id"]), space, UUID(episode["id"]))
