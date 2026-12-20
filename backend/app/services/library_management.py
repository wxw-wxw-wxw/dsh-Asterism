"""Explicit desktop management commands. No model calls inside SQLite transactions."""
from hashlib import sha256
from uuid import UUID

from pydantic import Field
from sqlalchemy import delete, func, select
from sqlalchemy.dialects.sqlite import insert

from app.models.context_operation import ContextOperation
from app.models.engineering import EngineeringEvent, EventRecord, PromptLibrarySelection, SessionLibraryBinding
from app.models.event_stream import DeletedSourceRange, EventStream, TurnReceipt
from app.models.event_vector_job import EventVectorJob
from app.schemas.engineering import EventSeal, Label, RequestModel, json_identity
from app.schemas.libraries import NativeSessionId
from app.schemas.turns import CompleteTurn
from app.services.engineering import EngineeringConflictError, EngineeringService, canonical_root
from app.services.retrieval import make_turn_search


def fingerprint(data):
    return sha256(json_identity(data).encode()).hexdigest()


class DeleteLibrary(RequestModel):
    preview: str = Field(pattern=r"^[0-9a-f]{64}$")
    confirm_name: str
    replacement_id: UUID | None = None


def deletion_preview(core: EngineeringService, key: str):
    library = core.library(key)
    if library.library_kind not in ("project", "custom"):
        raise EngineeringConflictError("System library cannot be removed.")
    session = core.repository.session
    bindings = session.scalars(select(SessionLibraryBinding).where(
        SessionLibraryBinding.library_id == key).order_by(SessionLibraryBinding.session_id)).all()
    roots = {row.workspace_root for row in bindings}
    targets = [{"id": p.id, "name": p.name} for p in core.libraries()
               if p.id != key and p.library_kind in ("project", "custom")
               and (p.root_path is None or roots == {p.root_path})] if bindings else []
    events = [(row.id, row.phase, row.status, row.updated_at.isoformat()) for row in session.execute(
        select(EngineeringEvent.id, EngineeringEvent.phase, EngineeringEvent.status, EngineeringEvent.updated_at)
        .where(EngineeringEvent.project_id == key).order_by(EngineeringEvent.id))]
    prompts = [tuple(row) for row in session.execute(select(
        PromptLibrarySelection.session_id, PromptLibrarySelection.request_id
    ).where(PromptLibrarySelection.library_id == key).order_by(
        PromptLibrarySelection.session_id, PromptLibrarySelection.request_id))]
    def count(model):
        return session.scalar(select(func.count()).select_from(model).where(model.project_id == key))

    impact = dict(library_id=key, name=library.name, event_count=len(events),
                  open_count=sum(item[1] == "open" for item in events),
                  record_count=count(EventRecord), vector_jobs=count(EventVectorJob),
                  selections=len(prompts), protected=bool(count(ContextOperation)),
                  sessions=[row.session_id for row in bindings], targets=targets)
    impact["preview"] = fingerprint([impact, events, prompts, library.updated_at.isoformat(),
                                     [(row.session_id, row.workspace_root) for row in bindings]])
    return impact


def delete_library(core: EngineeringService, key: str, command: DeleteLibrary):
    repo = core.repository
    session = repo.session
    with repo.write():
        impact = deletion_preview(core, key)
        if impact["protected"] or impact["preview"] != command.preview or command.confirm_name != impact["name"]:
            raise EngineeringConflictError("Protected library or changed deletion plan.")
        target = str(command.replacement_id) if command.replacement_id else None
        if bool(impact["sessions"]) != bool(target) or target and not any(
                item["id"] == target for item in impact["targets"]):
            raise EngineeringConflictError("Choose a compatible destination for future turns.")
        for sid in impact["sessions"]:
            binding = repo.session_library(sid)
            binding.library_id = target
            binding.created_library_name = None
        session.flush()
        # Turn receipts reference projects. Keep only the session ID and source range.
        ranges = select(TurnReceipt.session_id, TurnReceipt.start_seq, TurnReceipt.end_seq).where(
            TurnReceipt.project_id == key)
        session.execute(insert(DeletedSourceRange).from_select(
            ["session_id", "start_seq", "end_seq"], ranges).on_conflict_do_nothing())
        session.execute(delete(PromptLibrarySelection).where(PromptLibrarySelection.library_id == key))
        for event in session.scalars(select(EngineeringEvent).where(EngineeringEvent.project_id == key)).all():
            core.delete(key, event.id, library_scope=True)
        session.execute(delete(EventStream).where(EventStream.project_id == key))
        session.execute(delete(TurnReceipt).where(TurnReceipt.project_id == key))
        session.delete(core.library(key))
    return {"deleted": key, "replacement_id": target}


class SourceSpan(RequestModel):
    start: int = Field(strict=True, ge=0)
    end: int = Field(strict=True, ge=1)


class HistoryPlan(RequestModel):
    session_id: NativeSessionId
    workspace: Label
    spans: list[SourceSpan]


class ImportTurn(CompleteTurn):
    preview: str = Field(pattern=r"^[0-9a-f]{64}$")
    session_id: NativeSessionId


def history_plan(core: EngineeringService, key: str, query: HistoryPlan):
    library = core.library(key)
    session = core.repository.session
    sid = str(query.session_id)
    root = canonical_root(query.workspace, require_directory=True)
    owner = core.repository.session_library(sid)
    if owner and owner.workspace_root != root:
        raise EngineeringConflictError("Session workspace changed.")
    identity = [key, library.name, sid, root, owner.library_id if owner else None]
    # Check all libraries, including moved events and deleted receipts. Never return other libraries' data.
    spans = []
    previous = -1
    for span in query.spans:
        start, end = span.start, span.end
        if start <= previous or end <= start:
            raise EngineeringConflictError("Invalid history boundaries.")
        previous = end
        existing = session.execute(select(TurnReceipt.start_seq, TurnReceipt.end_seq, TurnReceipt.status)
            .where(TurnReceipt.session_id == sid, TurnReceipt.end_seq >= start, TurnReceipt.start_seq <= end)).all()
        if session.scalar(select(DeletedSourceRange.session_id).where(
                DeletedSourceRange.session_id == sid, DeletedSourceRange.start_seq <= end,
                DeletedSourceRange.end_seq >= start).limit(1)) or any(row.status == "deleted" for row in existing):
            state = "deleted"
        elif existing:
            state = "duplicate" if len(existing) == 1 and existing[0][:2] == (start, end) else "conflict"
        elif session.scalar(select(EventRecord.id).where(EventRecord.dsh_session_id == sid,
                                  EventRecord.event_seq.between(start, end)).limit(1)):
            state = "conflict"
        else:
            state = "ready"
        spans.append(dict(start=start, end=end, state=state, preview=fingerprint([identity, start, end, state])))
    return dict(library_id=key, name=library.name, session_id=sid, spans=spans)


def import_turn(core: EngineeringService, key: str, payload: ImportTurn):
    """Seal one historical turn independently, leaving current streams and bindings untouched."""
    sid = str(payload.session_id)
    header, events = payload.source_header, payload.events
    analysis = payload.analysis
    start, end = events[0]["seq"], events[-1]["seq"]
    if header["id"] != sid or header.get("origin") == "subagent" or analysis.action != "start":
        raise EngineeringConflictError("History must be a separate event from the selected session.")
    repo = core.repository
    with repo.write():
        plan = history_plan(core, key, HistoryPlan(session_id=sid, workspace=header["cwd"],
                                                  spans=[SourceSpan(start=start, end=end)]))
        row = plan["spans"][0]
        if row["state"] != "ready" or row["preview"] != payload.preview:
            raise EngineeringConflictError("Recheck this source before importing.")
        event = EngineeringEvent(project_id=key, title=analysis.title, event_type=analysis.event_type)
        repo.add(event)
        core.append_records(key, event.id, payload, bound_workspace=canonical_root(header["cwd"]),
                            recording_session=sid, confirmed_import=True)
        repo.add(TurnReceipt(project_id=key, session_id=sid, start_seq=start, end_seq=end,
                             request_hash=fingerprint(payload.model_dump(mode="json")), event_id=event.id))
        repo.session.add(make_turn_search(key, event.id, sid, events, analysis.retrieval))
        core.seal(key, event.id, EventSeal(summary=analysis.summary, expected_record_count=len(events)), library_scope=True)
    return {"library_id": key, "session_id": sid, "event_id": event.id, "end": end}
