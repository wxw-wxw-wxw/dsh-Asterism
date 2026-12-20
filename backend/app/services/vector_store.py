from uuid import UUID

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob, VectorStoreBinding
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex


class VectorStorePairingError(RuntimeError):
    """The current Chroma library cannot be used with this SQLite database."""


def bind_vector_store(session: Session, index: ChromaEventIndex, *, confirm_original: bool = False) -> UUID:
    """Commit the one-time pairing before any event vector operation can proceed."""
    with EngineeringRepository(session).write():
        binding = session.get(VectorStoreBinding, 1)
        if binding is not None:
            return _require_matching_store(index, binding)

        # Unbound indexing jobs cannot have written vectors. Bound jobs and cleanup tasks may have.
        bound_jobs = select(EventVectorJob.id).where(EventVectorJob.model_key.is_not(None)).exists()
        cleanup_tasks = select(EventVectorCleanupTask.event_id).exists()
        if not confirm_original and session.scalar(select(or_(bound_jobs, cleanup_tasks))):
            raise VectorStorePairingError("original_store_confirmation_required")
        store_id = index.store_id(create=True)
        if store_id is None:
            raise VectorStorePairingError("store_identity_missing")
        session.add(VectorStoreBinding(store_id=str(store_id)))
        return store_id


def require_vector_store(session: Session, index: ChromaEventIndex) -> UUID:
    """Verify the committed pairing without adopting or modifying either store."""
    binding = session.get(VectorStoreBinding, 1)
    if binding is None:
        raise VectorStorePairingError("store_unbound")
    return _require_matching_store(index, binding)


def _require_matching_store(index: ChromaEventIndex, binding: VectorStoreBinding) -> UUID:
    expected = UUID(binding.store_id)
    if index.store_id() != expected:
        raise VectorStorePairingError("store_mismatch")
    return expected
