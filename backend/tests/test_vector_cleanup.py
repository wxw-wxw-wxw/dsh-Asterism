from unittest.mock import Mock
from uuid import uuid4

import pytest
from sqlalchemy import event as sqlalchemy_event

from app.models.event_vector_job import EventVectorCleanupTask
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services.vector_cleanup import VectorCleanupError, VectorCleanupExecutor
from app.services.vector_store import bind_vector_store
from tests.test_engineering import event_url
from tests.test_event_vector_job_claims import SPACE
from tests.test_vector_embedding import archived_event, claim_job, sessions
from tests.test_vector_indexing import coordinates, index


@pytest.fixture
def pending_cleanup(client, archived_event, sessions):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    assert client.delete(event_url(owner, episode)).status_code == 204
    return claim


@pytest.mark.parametrize(("delete_raises", "presence", "error"), [
    (True, False, None),
    (False, True, "target_still_present"),
    (True, True, "delete_failed"),
    (False, None, "read_failed"),
    (True, None, "read_failed"),
])
def test_only_confirmed_absence_removes_task(pending_cleanup, sessions, delete_raises, presence, error):
    claim = pending_cleanup
    index_stub = Mock(spec=ChromaEventIndex)
    index_stub.store_id.return_value = uuid4()
    with sessions() as session:
        bind_vector_store(session, index_stub, confirm_original=True)
    if delete_raises:
        index_stub.delete.side_effect = RuntimeError("private delete details")
    if presence is None:
        index_stub.contains.side_effect = RuntimeError("private read details")
    else:
        index_stub.contains.return_value = presence
    executor = VectorCleanupExecutor(sessions, index_stub)

    if error is None:
        assert executor.execute_next(claim.project_id) is True
    else:
        with pytest.raises(VectorCleanupError, match=f"^{error}$"):
            executor.execute_next(claim.project_id)
    index_stub.delete.assert_called_once_with(*coordinates(claim))
    index_stub.contains.assert_called_once_with(*coordinates(claim))
    with sessions() as session:
        task = EngineeringRepository(session).next_vector_cleanup_task(claim.project_id)
        assert (task is not None) == (error is not None)


def test_live_event_is_protected_even_if_a_cleanup_task_exists(archived_event, sessions):
    owner, episode = archived_event
    with sessions.begin() as session:
        session.add(EventVectorCleanupTask(project_id=owner["id"], event_id=episode["id"],
                                           model_key=SPACE.model_key, dimensions=SPACE.dimensions))
    index_stub = Mock(spec=ChromaEventIndex)
    executor = VectorCleanupExecutor(sessions, index_stub)
    with pytest.raises(VectorCleanupError, match="^event_still_exists$"):
        executor.execute_next(owner["id"])
    assert index_stub.mock_calls == []
    with sessions() as session:
        assert EngineeringRepository(session).next_vector_cleanup_task(owner["id"]) is not None


def test_real_chroma_removes_only_registered_record(pending_cleanup, sessions, index):
    claim = pending_cleanup
    project, space, event = coordinates(claim)
    foreign_project, other_event = uuid4(), uuid4()
    other_model = EmbeddingSpace("different-model", space.dimensions)
    index.upsert(project, space, event, [1, 0])
    index.upsert(foreign_project, space, event, [1, 0])
    index.upsert(project, other_model, event, [1, 0])
    index.upsert(project, space, other_event, [0, 1])
    executor = VectorCleanupExecutor(sessions, index)

    assert executor.execute_next(str(foreign_project)) is False
    assert index.contains(project, space, event)
    assert executor.execute_next(claim.project_id) is True
    assert not index.contains(project, space, event)
    assert index.contains(foreign_project, space, event)
    assert index.contains(project, other_model, event)
    assert index.contains(project, space, other_event)
    assert executor.execute_next(claim.project_id) is False


def test_missing_collection_can_be_confirmed_without_creating_it(pending_cleanup, sessions, index):
    claim = pending_cleanup
    executor = VectorCleanupExecutor(sessions, index)
    assert executor.execute_next(claim.project_id) is True
    assert index._collection(*coordinates(claim)[:2]) is None


def test_real_chroma_can_retry_after_sqlite_acknowledgement_rolls_back(pending_cleanup, sessions, index):
    claim = pending_cleanup
    index.upsert(*coordinates(claim), [1, 0])
    executor = VectorCleanupExecutor(sessions, index)

    def fail_acknowledgement(session, _):
        if any(isinstance(row, EventVectorCleanupTask) for row in session.deleted):
            raise RuntimeError("forced cleanup acknowledgement rollback")

    sqlalchemy_event.listen(sessions, "after_flush", fail_acknowledgement)
    try:
        with pytest.raises(RuntimeError, match="forced cleanup acknowledgement rollback"):
            executor.execute_next(claim.project_id)
    finally:
        sqlalchemy_event.remove(sessions, "after_flush", fail_acknowledgement)
    assert not index.contains(*coordinates(claim))
    with sessions() as session:
        assert EngineeringRepository(session).next_vector_cleanup_task(claim.project_id) is not None

    assert executor.execute_next(claim.project_id) is True
    assert executor.execute_next(claim.project_id) is False
