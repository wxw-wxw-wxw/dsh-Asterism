from unittest.mock import Mock
from uuid import UUID, uuid4

from sqlalchemy import event as sqlalchemy_event

from app.models.event_vector_job import EventVectorCleanupTask
from app.repositories.vector_index import ChromaEventIndex
from app.services.vector_cleanup import VectorCleanupExecutor
from app.services.vector_reconciliation import (
    VectorAddress, VectorDifference, VectorReadFailure, VectorReconciliationReport, enqueue_orphan_cleanup,
    reconcile_vector_index,
)
from app.services.vector_store import bind_vector_store
from tests.test_engineering import event, event_url, project
from tests.test_event_vector_job_claims import SPACE
from tests.test_vector_embedding import archived_event, sessions
from tests.test_vector_indexing import index


def bound_index_stub(sessions):
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    index.contains.return_value = True
    with sessions() as session:
        bind_vector_store(session, index)
    return index


def orphan_report(*targets):
    return VectorReconciliationReport(differences=tuple(VectorDifference("orphan", target) for target in targets))


def test_reconciled_orphan_reuses_exact_cleanup_without_touching_live_event(client, sessions, index, tmp_path):
    owner = project(client, tmp_path)
    existing = UUID(event(client, owner)["id"])
    orphan = VectorAddress(UUID(owner["id"]), uuid4(), SPACE)
    index.upsert(orphan.project_id, SPACE, orphan.event_id, [1, 0])
    index.upsert(orphan.project_id, SPACE, existing, [1, 0])
    report = reconcile_vector_index(sessions, index)
    assert {difference.kind for difference in report.differences} == {"orphan", "untracked"}

    result, = enqueue_orphan_cleanup(sessions, index, report)
    assert (result.target, result.status) == (orphan, "queued")
    duplicate, = enqueue_orphan_cleanup(sessions, index, report)
    assert duplicate.status == "already_queued"
    assert index.contains(orphan.project_id, SPACE, orphan.event_id)

    executor = VectorCleanupExecutor(sessions, index)
    assert executor.execute_next(owner["id"]) is True
    assert executor.execute_next(owner["id"]) is False
    assert not index.contains(orphan.project_id, SPACE, orphan.event_id)
    assert index.contains(orphan.project_id, SPACE, existing)
    assert enqueue_orphan_cleanup(sessions, index, report)[0].status == "vector_missing"


def test_stale_orphan_report_cannot_queue_a_live_or_released_event(client, archived_event, sessions):
    owner, episode = archived_event
    index = bound_index_stub(sessions)
    target = VectorAddress(UUID(owner["id"]), UUID(episode["id"]), SPACE)
    assert client.post(event_url(owner, episode) + "/release").status_code == 200

    result, = enqueue_orphan_cleanup(sessions, index, orphan_report(target))

    assert result.status == "source_exists"
    index.contains.assert_not_called()
    with sessions() as session:
        assert session.get(EventVectorCleanupTask, target.cleanup_key()) is None


def test_target_read_failure_does_not_queue_target_or_block_other_confirmed_orphans(sessions):
    index = bound_index_stub(sessions)
    failed, healthy = (VectorAddress(uuid4(), uuid4(), SPACE) for _ in range(2))
    index.contains.side_effect = [RuntimeError("private Chroma details"), True]
    report = VectorReconciliationReport(orphan_report(failed, healthy).differences,
                                        (VectorReadFailure("chroma_inventory", "invalid_collection"),))

    results = enqueue_orphan_cleanup(sessions, index, report)

    assert [(result.status, result.code) for result in results] == [("failed", "RuntimeError"), ("queued", None)]
    with sessions() as session:
        assert session.get(EventVectorCleanupTask, failed.cleanup_key()) is None
        assert session.get(EventVectorCleanupTask, healthy.cleanup_key()) is not None


def test_pairing_mismatch_prevents_registration_and_stops_the_run(sessions):
    index = bound_index_stub(sessions)
    first, second = (VectorAddress(uuid4(), uuid4(), SPACE) for _ in range(2))
    index.store_id.return_value = uuid4()

    result, = enqueue_orphan_cleanup(sessions, index, orphan_report(first, second))

    assert (result.target, result.status, result.code) == (first, "failed", "store_mismatch")
    index.contains.assert_not_called()
    with sessions() as session:
        assert session.get(EventVectorCleanupTask, first.cleanup_key()) is None
        assert session.get(EventVectorCleanupTask, second.cleanup_key()) is None


def test_failed_task_commit_rolls_back_and_can_be_retried(sessions):
    index = bound_index_stub(sessions)
    target = VectorAddress(uuid4(), uuid4(), SPACE)
    report = orphan_report(target)

    def fail_after_flush(session, _):
        if any(isinstance(row, EventVectorCleanupTask) for row in session.new):
            raise RuntimeError("forced cleanup queue rollback")

    sqlalchemy_event.listen(sessions, "after_flush", fail_after_flush)
    try:
        result, = enqueue_orphan_cleanup(sessions, index, report)
    finally:
        sqlalchemy_event.remove(sessions, "after_flush", fail_after_flush)
    assert (result.status, result.code) == ("failed", "RuntimeError")
    with sessions() as session:
        assert session.get(EventVectorCleanupTask, target.cleanup_key()) is None
    assert enqueue_orphan_cleanup(sessions, index, report)[0].status == "queued"
