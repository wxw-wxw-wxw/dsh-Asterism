from collections.abc import Callable
from datetime import timedelta
from logging import getLogger
from pathlib import Path
from threading import Event

from sqlalchemy.orm import Session

from app.config import library_event_vector_search_enabled
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.services.engineering import EngineeringService
from app.services.vector_embedding import FastEmbedEncoder, PassageEncoder, VectorEmbeddingError, VectorJobEmbeddingExecutor
from app.services.vector_indexing import VectorIndexingError, VectorJobIndexer
from app.services.vector_store import VectorStorePairingError, require_vector_store


logger = getLogger(__name__)
POLL_SECONDS = 5
TASKS_PER_PROJECT = 4
LEASE_DURATION = timedelta(minutes=5)


def run_local_vector_indexing(sessions: Callable[[], Session], index: ChromaEventIndex, stop: Event,
                              config: tuple[str, str, Path],
                              on_ready: Callable[[FastEmbedEncoder], None] | None = None) -> None:
    if stop.is_set():
        return
    model, revision, directory = config
    try:
        encoder = FastEmbedEncoder(model_name=model, revision=revision, model_directory=directory)
    except Exception as error:
        logger.warning("Local embedding worker could not load its configured model (%s).", type(error).__name__)
        return
    if on_ready is not None:
        on_ready(encoder)
    run_vector_indexing(sessions, index, encoder, stop)


def run_vector_indexing(sessions: Callable[[], Session], index: ChromaEventIndex,
                        encoder: PassageEncoder, stop: Event) -> None:
    indexer = VectorJobIndexer(sessions, index, VectorJobEmbeddingExecutor(sessions, encoder))
    while not stop.is_set():
        try:
            _process_pending_vectors(sessions, index, encoder, indexer, stop)
        except Exception as error:
            reason = str(error) if isinstance(error, VectorStorePairingError) else type(error).__name__
            logger.warning("Vector indexing deferred (%s).", reason)
        stop.wait(POLL_SECONDS)


def _process_pending_vectors(sessions: Callable[[], Session], index: ChromaEventIndex, encoder: PassageEncoder,
                             indexer: VectorJobIndexer, stop: Event) -> None:
    model_key, dimensions = encoder.space.model_key, encoder.space.dimensions
    with sessions() as session:
        require_vector_store(session, index)
        repository = EngineeringRepository(session)
        if library_event_vector_search_enabled() and repository.unindexed_library_events(model_key, dimensions, 1):
            # Recheck under the writer reservation so a concurrent seal cannot enqueue twice.
            with repository.write():
                service = EngineeringService(repository)
                for event in repository.unindexed_library_events(model_key, dimensions, 100):
                    service.register_event_vector(event)
        projects = repository.projects_with_pending_vectors(model_key, dimensions)
    for project_id in projects:
        for _ in range(TASKS_PER_PROJECT):
            if stop.is_set():
                return
            with sessions() as session:
                service = EngineeringService(EngineeringRepository(session))
                claim = service.claim_next_vector_job(project_id, encoder.space, lease_for=LEASE_DURATION)
            if claim is None:
                break
            try:
                indexer.execute(claim)
            except VectorStorePairingError:
                raise
            except Exception as error:
                reason = str(error) if isinstance(error, (VectorEmbeddingError, VectorIndexingError)) else type(error).__name__
                logger.warning("Vector indexing attempt deferred for project %s (%s).", project_id, reason)
                break
