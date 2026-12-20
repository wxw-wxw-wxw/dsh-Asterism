from collections.abc import Callable
from uuid import UUID

from sqlalchemy.orm import Session

from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services.vector_store import require_vector_store


class VectorCleanupError(RuntimeError):
    """A body-free failure code for an unacknowledged cleanup task."""


class VectorCleanupExecutor:
    """Process one pending target against the Chroma store used for indexing."""

    def __init__(self, sessions: Callable[[], Session], index: ChromaEventIndex) -> None:
        self._sessions = sessions
        self._index = index

    def execute_next(self, project_id: str) -> bool:
        """Return whether the oldest task in this project was verified and removed."""
        with self._sessions() as session:
            repository = EngineeringRepository(session)
            # Serialize cleanup attempts with each other and with index writes.
            with repository.write():
                task = repository.next_vector_cleanup_task(project_id)
                if task is None:
                    return False
                if repository.get_event(task.project_id, task.event_id) is not None:
                    raise VectorCleanupError("event_still_exists")

                try:
                    project = UUID(task.project_id)
                    event = UUID(task.event_id)
                    space = EmbeddingSpace(task.model_key, task.dimensions)
                except ValueError:
                    raise VectorCleanupError("invalid_target") from None
                if (str(project), str(event)) != (task.project_id, task.event_id):
                    raise VectorCleanupError("invalid_target")

                require_vector_store(session, self._index)
                delete_failed = False
                try:
                    self._index.delete(project, space, event)
                except Exception:
                    delete_failed = True
                try:
                    still_present = self._index.contains(project, space, event)
                except Exception:
                    raise VectorCleanupError("read_failed") from None
                if still_present:
                    raise VectorCleanupError("delete_failed" if delete_failed else "target_still_present")
                session.delete(task)
        return True
