from collections.abc import Callable
from datetime import timedelta
from logging import getLogger
from threading import Event
from uuid import UUID, uuid4

from sqlalchemy import and_, exists, or_, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVectorCleanup, KnowledgeVectorScanSchedule, KnowledgeVersion
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.repositories.knowledge_vector_index import ChunkKey
from app.repositories.vector_index import ChromaEventIndex
from app.schemas.engineering import as_utc
from app.services.knowledge_source_scope import KnowledgeSourceScope
from app.services.vector_reconciliation_worker import SCAN_INTERVAL, SCHEDULE_RETRY_SECONDS
from app.services.vector_store import require_vector_store


logger = getLogger(__name__)


def current_chunks(query):
    return query.select_from(KnowledgeChunk).join(KnowledgeDocument, and_(
        KnowledgeDocument.id == KnowledgeChunk.document_id, KnowledgeDocument.current_version == KnowledgeChunk.version,
    ))


def current_keys(session: Session, source: KnowledgeSourceScope | None = None) -> set[ChunkKey]:
    query = current_chunks(select(KnowledgeChunk.document_id, KnowledgeChunk.version, KnowledgeChunk.number))
    if source:
        query = query.join(KnowledgeVersion, and_(KnowledgeVersion.document_id == KnowledgeChunk.document_id,
                                                 KnowledgeVersion.version == KnowledgeChunk.version)).where(*source.conditions())
    rows = session.execute(query)
    return {tuple(row) for row in rows}


def enqueue_knowledge_vector_cleanup(session: Session, key: ChunkKey) -> None:
    document, version, number = key
    session.execute(insert(KnowledgeVectorCleanup).values(document_id=document, version=version, number=number)
                    .on_conflict_do_nothing())


def knowledge_vector_scope(session: Session, store: ChromaEventIndex, *, create: bool = True) -> UUID | None:
    with EngineeringRepository(session).write():
        require_vector_store(session, store)
        state = session.get(KnowledgeVectorScanSchedule, 1)
        if state is not None:
            return UUID(state.scope_id)
        if create:
            scope = uuid4()
            session.add(KnowledgeVectorScanSchedule(id=1, scope_id=str(scope), next_scan_at=utc_now() + SCAN_INTERVAL))
            return scope
        return None


def _still_current(session: Session, target: ChunkKey) -> bool:
    document, version, number = target
    if not number:
        owner = session.get(KnowledgeDocument, document)
        return owner is not None and owner.current_version == version
    source = current_chunks(select(KnowledgeChunk.number)).where(KnowledgeChunk.document_id == document,
                                                                KnowledgeChunk.version == version,
                                                                KnowledgeChunk.number == number)
    return bool(session.scalar(select(exists(source))))


def cleanup_next(sessions: Callable[[], Session], store: ChromaEventIndex, scope: UUID) -> bool:
    target = None
    try:
        with sessions() as session, EngineeringRepository(session).write():
            row = session.scalar(select(KnowledgeVectorCleanup).where(or_(KnowledgeVectorCleanup.next_attempt_at.is_(None),
                                 KnowledgeVectorCleanup.next_attempt_at <= utc_now())).order_by(
                KnowledgeVectorCleanup.document_id, KnowledgeVectorCleanup.version, KnowledgeVectorCleanup.number).limit(1))
            if row is None:
                return False
            require_vector_store(session, store)
            target = (row.document_id, row.version, row.number)
            # Serialize the current-version check and Chroma deletion with writes from the indexing worker.
            if not _still_current(session, target):
                store.knowledge_chunks(scope).delete(target)
            session.delete(row)
    except Exception as error:
        if target is None:
            raise
        with sessions() as session, EngineeringRepository(session).write():
            row = session.get(KnowledgeVectorCleanup, target)
            if row is not None:
                row.next_attempt_at = utc_now() + timedelta(minutes=1)
                row.last_error = type(error).__name__[:64]
        logger.warning("Knowledge vector cleanup will retry (%s).", type(error).__name__)
    return True


def run_knowledge_vector_cleanup(sessions: Callable[[], Session], store: ChromaEventIndex, scope: UUID, stop: Event) -> None:
    while not stop.is_set():
        try:
            for _ in range(16):
                if stop.is_set() or not cleanup_next(sessions, store, scope):
                    break
        except Exception as error:
            logger.warning("Knowledge vector cleanup deferred (%s).", type(error).__name__)
        stop.wait(5)


def reserve_daily_knowledge_scan(sessions: Callable[[], Session], store: ChromaEventIndex) -> float:
    with sessions() as session, EngineeringRepository(session).write():
        now = utc_now()
        schedule = session.get(KnowledgeVectorScanSchedule, 1)
        if schedule is None:
            raise RuntimeError("Knowledge vector scope is missing.")
        remaining = (as_utc(schedule.next_scan_at) - now).total_seconds()
        if remaining > 0:
            return remaining
        require_vector_store(session, store)
        schedule.next_scan_at = now + SCAN_INTERVAL
        return 0


def reconcile_knowledge_orphans(sessions: Callable[[], Session], store: ChromaEventIndex, scope: UUID) -> int:
    with sessions() as session:
        require_vector_store(session, store)
    candidates = store.knowledge_chunks(scope).inventory()
    with sessions() as session, EngineeringRepository(session).write():
        require_vector_store(session, store)
        # Compare after inventory, so a newly indexed current chunk cannot become a false orphan.
        orphans = candidates - current_keys(session)
        for key in sorted(orphans):
            enqueue_knowledge_vector_cleanup(session, key)
    return len(orphans)


def run_daily_knowledge_reconciliation(sessions: Callable[[], Session], store: ChromaEventIndex, scope: UUID, stop: Event) -> None:
    while not stop.is_set():
        wait_seconds = SCHEDULE_RETRY_SECONDS
        try:
            wait_seconds = reserve_daily_knowledge_scan(sessions, store)
            if wait_seconds == 0 and not stop.is_set():
                count = reconcile_knowledge_orphans(sessions, store, scope)
                logger.info("Daily Knowledge vector reconciliation found %s orphan IDs.", count)
        except Exception as error:
            logger.warning("Daily Knowledge vector reconciliation deferred (%s).", type(error).__name__)
        if wait_seconds:
            stop.wait(wait_seconds)
