from datetime import timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import Field, StrictBool, StringConstraints
from sqlalchemy import case, func, select
from sqlalchemy.dialects.sqlite import insert

from app.api.engineering import ServiceDependency
from app.schemas.libraries import NativeSessionId
from app.models.engineering import EventRecord
from app.models.me import MeReadDay, MeRetention, MeSuggestion, PersonalMemory, SessionMeAccess
from app.models.memory import MemoryItem, utc_now
from app.schemas.engineering import RequestModel, TimelineActivity, UTCTime, as_utc
from app.services.retrieval import visible_text


router = APIRouter(prefix="/me", tags=["me"])
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Content = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]
Kind = Literal["profile", "preference"]


class MeCreate(RequestModel):
    type: Kind
    title: Title
    content: Content
    source_record_id: UUID | None = None


class MeChange(RequestModel):
    version: int = Field(ge=1, strict=True)
    expected_updated_at: UTCTime
    action: Literal["edit", "release", "reactivate", "delete", "set_retained"]
    type: Kind | None = None
    title: Title | None = None
    content: Content | None = None
    retained: StrictBool | None = None


class MeAccess(RequestModel):
    enabled: StrictBool


class MeReadItem(RequestModel):
    id: int = Field(gt=0, le=9007199254740991, strict=True)
    updated_at: UTCTime


class MeRead(RequestModel):
    items: list[MeReadItem] = Field(min_length=1, max_length=3)


class SuggestionFields(RequestModel):
    type: Kind
    title: Title
    content: Content


class SuggestionCreate(SuggestionFields):
    message_id: Annotated[str, StringConstraints(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")]
    event_seq: int | None = Field(default=None, strict=True, ge=0, le=9007199254740991)


def create_personal(repo, values, *, source_kind="manual", source_record_id=None):
    memory = MemoryItem(type=values.type, title=values.title, content=values.content, scope_type="personal", source=source_kind)
    repo.session.add(memory)
    repo.session.flush()
    personal = PersonalMemory(memory_id=memory.id, source_record_id=source_record_id)
    repo.session.add(personal)
    return memory, personal


def view(memory, personal, suggestion=None, *, retained=False, activity=None):
    return {"id": memory.id, "type": memory.type, "title": memory.title, "content": memory.content,
            "status": memory.status, "version": memory.version, "created_at": as_utc(memory.created_at),
            "updated_at": as_utc(memory.updated_at),
            "retained": retained, "activity": activity,
            "source_record_id": personal.source_record_id,
            "source_session_id": suggestion.session_id if suggestion else None,
            "source_event_seq": suggestion.event_seq if suggestion else None}


def scoped_items():
    return (select(MemoryItem, PersonalMemory, MeSuggestion)
            .join(PersonalMemory, PersonalMemory.memory_id == MemoryItem.id)
            .outerjoin(MeSuggestion, MeSuggestion.accepted_memory_id == MemoryItem.id))


def me_activity(db, ids: list[int]):
    if not ids:
        return {}
    today = utc_now().date()
    recent = MeReadDay.day.between(today - timedelta(days=29), today)
    rows = db.execute(select(MeReadDay.memory_id, func.max(MeReadDay.last_used_at),
                             func.count(case((recent, 1))))
                      .where(MeReadDay.memory_id.in_(ids)).group_by(MeReadDay.memory_id))
    return {memory_id: TimelineActivity(last_used_at=last_used, active_days_30d=days)
            for memory_id, last_used, days in rows}


@router.get("/items")
def list_me(service: ServiceDependency, response: Response, before: Annotated[int | None, Query(gt=0)] = None):
    response.headers["Cache-Control"] = "no-store"
    db = service.repository.session
    statement = scoped_items().add_columns(MeRetention.memory_id.is_not(None)).outerjoin(
        MeRetention, MeRetention.memory_id == MemoryItem.id)
    if before is not None:
        statement = statement.where(MemoryItem.id < before)
    rows = db.execute(statement.order_by(MemoryItem.id.desc()).limit(21)).all()
    activity = me_activity(db, [row[0].id for row in rows[:20]])
    return {"items": [view(memory, personal, suggestion, retained=retained, activity=activity.get(memory.id))
                      for memory, personal, suggestion, retained in rows[:20]],
            "next_before": rows[19][0].id if len(rows) > 20 else None}


@router.post("/items", status_code=201)
def save_me(payload: MeCreate, service: ServiceDependency):
    repo = service.repository
    source_id = str(payload.source_record_id) if payload.source_record_id else None
    with repo.write():
        source_kind = "manual"
        if source_id:
            source = repo.session.get(EventRecord, source_id)
            if source is None or source.event_type not in ("user/message", "assistant/message") or not visible_text([source.raw_event]).strip():
                raise HTTPException(404, "Archived source is unavailable.")
            if source.event_type == "assistant/message":
                source_kind = "ai_suggested"
        memory, personal = create_personal(repo, payload, source_kind=source_kind, source_record_id=source_id)
    return view(memory, personal)


@router.post("/items/{memory_id}")
def change_me(memory_id: int, payload: MeChange, service: ServiceDependency):
    repo = service.repository
    with repo.write():
        row = repo.session.execute(scoped_items().where(MemoryItem.id == memory_id)).one_or_none()
        if row is None:
            raise HTTPException(404, "Personal memory was not found.")
        memory, personal, suggestion = row
        if memory.version != payload.version or as_utc(memory.updated_at) != payload.expected_updated_at:
            raise HTTPException(409, "Personal memory changed since it was opened.")
        fields = (payload.type, payload.title, payload.content)
        retention = repo.session.get(MeRetention, memory_id)
        retained = retention is not None
        if payload.action != "set_retained" and payload.retained is not None:
            raise HTTPException(422, "Retention is a separate change.")
        if payload.action == "edit":
            if any(value is None for value in fields):
                raise HTTPException(422, "Editing requires type, title and content.")
            memory.type, memory.title, memory.content = fields
        elif payload.action == "set_retained":
            if payload.retained is None or any(value is not None for value in fields):
                raise HTTPException(422, "Retention changes require only a retention flag.")
            if payload.retained and not retained:
                repo.session.add(MeRetention(memory_id=memory_id))
            elif not payload.retained and retention is not None:
                repo.session.delete(retention)
            retained = payload.retained
        else:
            if any(value is not None for value in fields):
                raise HTTPException(422, "Unexpected personal memory fields.")
            if payload.action == "delete":
                repo.session.delete(memory)
                return Response(status_code=204)
            if (payload.action == "release") != (memory.status == "active"):
                raise HTTPException(409, "Personal memory is already in the requested state.")
            memory.status = "released" if payload.action == "release" else "active"
            memory.released_at = utc_now() if payload.action == "release" else None
        memory.version += 1
        memory.updated_at = utc_now()
    return view(memory, personal, suggestion, retained=retained, activity=me_activity(repo.session, [memory_id]).get(memory_id))


@router.get("/items/{memory_id}/source")
def me_source(memory_id: int, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    db = service.repository.session
    personal = db.get(PersonalMemory, memory_id)
    record = db.get(EventRecord, personal.source_record_id) if personal and personal.source_record_id else None
    if record is None:
        raise HTTPException(404, "Archived source is unavailable.")
    text = visible_text([record.raw_event])
    return {"session_id": record.dsh_session_id, "event_seq": record.event_seq, "event_id": record.event_id,
            "library_id": record.project_id, "text": text[:2000], "truncated": len(text) > 2000}


@router.post("/sessions/{session_id}/suggestions")
def propose_me(session_id: NativeSessionId, payload: SuggestionCreate, service: ServiceDependency):
    repo = service.repository
    sid = str(session_id)
    with repo.write():
        service.session_library(sid)
        old = repo.session.scalar(select(MeSuggestion).where(MeSuggestion.session_id == sid, MeSuggestion.message_id == payload.message_id))
        if old is not None:
            return {"state": "already_submitted"}
        pending = repo.session.scalar(select(func.count()).select_from(MeSuggestion).where(MeSuggestion.state == "pending"))
        if pending >= 20:
            return {"state": "queue_full"}
        repo.session.add(MeSuggestion(id=str(uuid4()), session_id=sid, **payload.model_dump()))
    return {"state": "pending"}


@router.get("/suggestions")
def pending_me(service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    rows = service.repository.session.scalars(select(MeSuggestion).where(MeSuggestion.state == "pending")
                                               .order_by(MeSuggestion.created_at.desc(), MeSuggestion.id).limit(20))
    return {"items": [{"id": row.id, "session_id": row.session_id, "event_seq": row.event_seq, "type": row.type,
                       "title": row.title, "content": row.content} for row in rows]}


def pending_suggestion(repo, suggestion_id: UUID):
    row = repo.session.get(MeSuggestion, str(suggestion_id), populate_existing=True)
    if row is None:
        raise HTTPException(404, "Suggestion was not found.")
    if row.state != "pending":
        raise HTTPException(409, "Suggestion has already been reviewed.")
    return row


def resolve_suggestion(row: MeSuggestion, state: Literal["accepted", "dismissed"]):
    row.state = state
    row.type = row.title = row.content = None
    if state == "dismissed":
        row.event_seq = None


@router.post("/suggestions/{suggestion_id}/accept", status_code=201)
def accept_me(suggestion_id: UUID, payload: SuggestionFields, service: ServiceDependency):
    repo = service.repository
    with repo.write():
        row = pending_suggestion(repo, suggestion_id)
        memory, personal = create_personal(repo, payload, source_kind="ai_suggested")
        repo.session.flush()
        row.accepted_memory_id = memory.id
        resolve_suggestion(row, "accepted")
    return view(memory, personal, row)


@router.post("/suggestions/{suggestion_id}/dismiss", status_code=204)
def dismiss_me(suggestion_id: UUID, service: ServiceDependency):
    repo = service.repository
    with repo.write():
        resolve_suggestion(pending_suggestion(repo, suggestion_id), "dismissed")
    return Response(status_code=204)


@router.get("/sessions/{session_id}")
def get_me_access(session_id: NativeSessionId, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    key = str(session_id)
    service.session_library(key)
    return {"enabled": service.repository.session.get(SessionMeAccess, key) is not None}


@router.put("/sessions/{session_id}")
def set_me_access(session_id: NativeSessionId, payload: MeAccess, service: ServiceDependency):
    repo = service.repository
    key = str(session_id)
    with repo.write():
        service.session_library(key)
        row = repo.session.get(SessionMeAccess, key)
        if payload.enabled and row is None:
            repo.session.add(SessionMeAccess(session_id=key))
        elif not payload.enabled and row is not None:
            repo.session.delete(row)
    return {"enabled": payload.enabled}


@router.get("/sessions/{session_id}/search")
def search_me(session_id: NativeSessionId, service: ServiceDependency, response: Response,
              q: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)],
              include_revision: Literal["true"] | None = None):
    response.headers["Cache-Control"] = "no-store"
    key = str(session_id)
    db = service.repository.session
    # Check the grant inside the same read statement so revocation wins on the next query.
    grant = select(SessionMeAccess.session_id).where(SessionMeAccess.session_id == key).exists()
    statement = select(MemoryItem).join(PersonalMemory, PersonalMemory.memory_id == MemoryItem.id).where(
        grant, MemoryItem.status == "active",
    ).order_by(MemoryItem.id.desc())
    query = q.casefold()
    items = []
    with db.scalars(statement.execution_options(yield_per=32)) as rows:
        for memory in rows:
            if query in memory.title.casefold() or query in memory.content.casefold():
                item = {"id": memory.id, "type": memory.type, "title": memory.title, "content": memory.content}
                if include_revision:
                    item["updated_at"] = as_utc(memory.updated_at)
                items.append(item)
                if len(items) == 3:
                    break
    return {"items": items}


@router.post("/sessions/{session_id}/read-activity")
def record_me_read(session_id: NativeSessionId, payload: MeRead, service: ServiceDependency, response: Response):
    """Record only returned revisions that are still active and readable by the same session."""
    response.headers["Cache-Control"] = "no-store"
    repo = service.repository
    db = repo.session
    with repo.write():
        if db.get(SessionMeAccess, str(session_id)) is None:
            return {"recorded": 0}
        received = {item.id: item.updated_at for item in payload.items}
        rows = db.execute(select(MemoryItem.id, MemoryItem.updated_at)
                          .join(PersonalMemory, PersonalMemory.memory_id == MemoryItem.id)
                          .where(MemoryItem.id.in_(received), MemoryItem.status == "active"))
        valid = [memory_id for memory_id, updated_at in rows if as_utc(updated_at) == received[memory_id]]
        if valid:
            now = utc_now()
            statement = insert(MeReadDay).values([{"memory_id": memory_id, "day": now.date(), "last_used_at": now}
                                                for memory_id in valid])
            db.execute(statement.on_conflict_do_update(
                index_elements=[MeReadDay.memory_id, MeReadDay.day],
                set_={"last_used_at": func.max(MeReadDay.last_used_at, statement.excluded.last_used_at)}))
    return {"recorded": len(valid)}
