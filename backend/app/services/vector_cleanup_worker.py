from collections.abc import Callable
from logging import getLogger
from threading import Event

from sqlalchemy.orm import Session

from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.services.vector_cleanup import VectorCleanupError, VectorCleanupExecutor
from app.services.vector_store import VectorStorePairingError


logger = getLogger(__name__)
POLL_SECONDS = 5.0
TASKS_PER_PROJECT = 16


def run_vector_cleanup(sessions: Callable[[], Session], index: ChromaEventIndex, stop: Event) -> None:
    """Resume exact cleanup from SQLite and check for new tasks until shutdown."""
    executor = VectorCleanupExecutor(sessions, index)
    while not stop.is_set():
        try:
            _process_pending_cleanup(sessions, executor, stop)
        except Exception as error:
            logger.warning("Could not read pending vector cleanup projects (%s).", type(error).__name__)
        stop.wait(POLL_SECONDS)


def _process_pending_cleanup(sessions: Callable[[], Session], executor: VectorCleanupExecutor, stop: Event) -> None:
    with sessions() as session:
        projects = EngineeringRepository(session).projects_with_vector_cleanup()
    for project_id in projects:
        # Limit each project's work per pass so a backlog cannot starve later projects.
        for _ in range(TASKS_PER_PROJECT):
            if stop.is_set():
                return
            try:
                if not executor.execute_next(project_id):
                    break
            except VectorStorePairingError as error:
                logger.warning("Vector cleanup paused (%s).", error)
                return
            except Exception as error:
                reason = str(error) if isinstance(error, VectorCleanupError) else type(error).__name__
                logger.warning("Vector cleanup deferred for project %s (%s).", project_id, reason)
                break
