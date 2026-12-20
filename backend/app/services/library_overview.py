"""Read-only aggregate overview for one event library."""

from sqlalchemy import LargeBinary, case, cast, func, select, union
from sqlalchemy.orm import Session

from app.models.engineering import EngineeringEvent, EventRecord, SessionLibraryBinding
from app.models.event_stream import TurnReceipt
from app.schemas.library_overview import LibraryOverview, OverviewSession
from app.services.engineering import EngineeringNotFoundError, EngineeringService

EVENT_LIBRARY_KINDS = ("project", "custom", "chat")


def _stored_bytes(column):
    """Count SQLite text/JSON bytes in the database so bodies stay off this layer."""
    return func.coalesce(func.length(cast(column, LargeBinary)), 0)


def _session_page(session: Session, library_id: str, limit: int, offset: int) -> tuple[int, list[OverviewSession]]:
    bound = select(SessionLibraryBinding.session_id).where(SessionLibraryBinding.library_id == library_id)
    recorded = select(EventRecord.dsh_session_id).where(EventRecord.project_id == library_id)
    merged = union(bound, recorded).subquery("library_sessions")
    identity = merged.c.session_id
    count = session.scalar(select(func.count()).select_from(merged)) or 0
    rows = session.execute(
        select(identity, identity.in_(bound), identity.in_(recorded))
        .order_by(identity).limit(limit).offset(offset)
    ).all()
    sessions = [OverviewSession(session_id=row[0], bound=bool(row[1]), has_records=bool(row[2]))
                for row in rows]
    return count, sessions


def library_overview(service: EngineeringService, library_id: str, limit: int, offset: int) -> LibraryOverview:
    library = service.library(library_id)
    if library.library_kind not in EVENT_LIBRARY_KINDS:
        raise EngineeringNotFoundError("Library overview is available only for event libraries.")
    session = service.repository.session
    events = session.execute(
        select(
            func.count(EngineeringEvent.id).label("event_count"),
            func.coalesce(func.sum(case((EngineeringEvent.phase == "open", 1), else_=0)), 0).label("open_count"),
            func.coalesce(func.sum(case((EngineeringEvent.phase == "sealed", 1), else_=0)), 0).label("sealed_count"),
            func.coalesce(func.sum(case((EngineeringEvent.status == "released", 1), else_=0)), 0).label("released_count"),
            func.coalesce(func.sum(
                _stored_bytes(EngineeringEvent.summary) + _stored_bytes(EngineeringEvent.working_summary)
            ), 0).label("event_bytes"),
        ).where(EngineeringEvent.project_id == library.id)
    ).one()
    records = session.execute(
        select(
            func.count(EventRecord.id).label("record_count"),
            func.coalesce(func.sum(
                _stored_bytes(EventRecord.raw_event) + _stored_bytes(EventRecord.source_header)
            ), 0).label("record_bytes"),
        ).where(EventRecord.project_id == library.id)
    ).one()
    turns = session.scalar(
        select(func.count()).select_from(TurnReceipt).where(
            TurnReceipt.project_id == library.id, TurnReceipt.status == "accepted",
        )
    ) or 0
    session_count, sessions = _session_page(session, library.id, limit, offset)
    next_offset = offset + limit if offset + limit < session_count else None
    return LibraryOverview(
        library_id=library.id,
        event_count=events.event_count,
        open_count=events.open_count,
        sealed_count=events.sealed_count,
        released_count=events.released_count,
        turn_count=turns,
        record_count=records.record_count,
        estimated_content_bytes=events.event_bytes + records.record_bytes,
        session_count=session_count,
        sessions=sessions,
        next_offset=next_offset,
    )
