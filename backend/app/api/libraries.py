from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import AwareDatetime

from app.api.engineering import PageLimit, PageOffset, ServiceDependency
from app.api.event_usage import ToolObservation, UsageBatch, write_usage
from app.api.retrieval import EndPath, SessionPath
from app.config import library_event_vector_search_enabled
from app.database import SessionLocal
from app.schemas.engineering import EventResponse, EventUpdate, Label, RecordResponse, TimelineResponse
from app.schemas.libraries import (ArchiveCorrection, LibraryCreate, LibraryRename, LibraryResponse, NativeSessionId, PromptIntentPut, PromptIntentResponse,
                                   PromptLibraryPut, PromptLibraryResponse,
                                   SessionLibraryPut, SessionLibraryResponse)
from app.schemas.library_overview import LibraryOverview
from app.schemas.retrieval import EventSearchResponse, EventSourcePage, SearchQuery, SourceCursor, TimelineQuery, TurnLookupResponse
from app.schemas.turns import ArchivePlan, ArchiveProgress, ReceiptResponse, StreamClose, StreamResponse, TurnApply
from app.services.engineering import EngineeringNotFoundError
from app.services.library_event_search import search_with_summary_vectors
from app.services.library_overview import library_overview
from app.services.library_management import (DeleteLibrary, HistoryPlan, ImportTurn, delete_library,
                                             deletion_preview, history_plan, import_turn)
from app.services.retrieval import RetrievalService
from app.services.turns import TurnService


router = APIRouter(prefix="/libraries", tags=["libraries"])
bindings_router = APIRouter(prefix="/session-library-bindings", tags=["libraries"])


@router.get("", response_model=list[LibraryResponse])
def list_libraries(service: ServiceDependency):
    return service.libraries()


@router.get("/{library_id}", response_model=LibraryResponse)
def get_library(library_id: str, service: ServiceDependency):
    return service.library(library_id)


@router.post("", response_model=LibraryResponse, status_code=status.HTTP_201_CREATED)
def create_library(payload: LibraryCreate, service: ServiceDependency):
    return service.create_library(payload)


# These are the human management routes. Agent routes below always derive scope from the session.
@router.patch("/{library_id}", response_model=LibraryResponse)
def rename_library(library_id: UUID, payload: LibraryRename, service: ServiceDependency):
    return service.rename_library(str(library_id), payload)


@router.get("/{library_id}/deletion")
def preview_removal(library_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return deletion_preview(service, str(library_id))


@router.post("/{library_id}/deletion")
def confirm_removal(library_id: UUID, payload: DeleteLibrary, service: ServiceDependency):
    return delete_library(service, str(library_id), payload)


@router.post("/{library_id}/history/plan")
def preview_import(library_id: UUID, payload: HistoryPlan, service: ServiceDependency):
    return history_plan(service, str(library_id), payload)


@router.post("/{library_id}/history/turn")
def confirm_import(library_id: UUID, payload: ImportTurn, service: ServiceDependency):
    return import_turn(service, str(library_id), payload)


@router.get("/{library_id}/timeline", response_model=TimelineResponse, response_model_exclude_unset=True)
def library_timeline(library_id: UUID, query: Annotated[TimelineQuery, Query()], service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return RetrievalService(service, library_scope=True).timeline(str(library_id), query)


@router.get("/{library_id}/overview", response_model=LibraryOverview)
def get_library_overview(library_id: UUID, service: ServiceDependency, response: Response,
                         limit: PageLimit = 20, offset: PageOffset = 0):
    response.headers["Cache-Control"] = "no-store"
    return library_overview(service, str(library_id), limit, offset)


@router.get("/{library_id}/events/{event_id}", response_model=EventResponse)
def managed_event(library_id: UUID, event_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return service.event(str(library_id), str(event_id), library_scope=True)


@router.get("/{library_id}/events/{event_id}/archive-progress", response_model=ArchiveProgress)
def event_archive_progress(library_id: UUID, event_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return TurnService(service).event_progress(str(library_id), str(event_id))


@router.get("/{library_id}/events/{event_id}/source-page", response_model=EventSourcePage)
def managed_source(library_id: UUID, event_id: UUID, cursor: Annotated[SourceCursor, Query()],
                   service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return RetrievalService(service, library_scope=True).source_page(str(library_id), str(event_id), cursor)


@router.patch("/{library_id}/events/{event_id}", response_model=EventResponse)
def update_managed_event(library_id: UUID, event_id: UUID, payload: EventUpdate, service: ServiceDependency,
                         expected_updated_at: AwareDatetime):
    return service.update_event(str(library_id), str(event_id), payload, library_scope=True,
                                expected_updated_at=expected_updated_at)


@router.post("/{library_id}/events/{event_id}/release", response_model=EventResponse)
def release_managed_event(library_id: UUID, event_id: UUID, service: ServiceDependency, expected_updated_at: AwareDatetime):
    return service.transition(str(library_id), str(event_id), library_scope=True,
                              release=True, expected_updated_at=expected_updated_at)


@router.post("/{library_id}/events/{event_id}/reactivate", response_model=EventResponse)
def reactivate_managed_event(library_id: UUID, event_id: UUID, service: ServiceDependency, expected_updated_at: AwareDatetime):
    return service.transition(str(library_id), str(event_id), library_scope=True,
                              release=False, expected_updated_at=expected_updated_at)


@router.delete("/{library_id}/events/{event_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_managed_event(library_id: UUID, event_id: UUID, service: ServiceDependency, expected_updated_at: AwareDatetime):
    service.delete(str(library_id), str(event_id), library_scope=True, expected_updated_at=expected_updated_at)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{library_id}/events/{event_id}/archive-destination", response_model=LibraryResponse)
def archive_correction_destination(library_id: UUID, event_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    event = service.event(str(library_id), str(event_id), library_scope=True)
    return service.archive_correction_destination(event)


@router.get("/{library_id}/events/{event_id}/archive-destinations")
def archive_destinations(library_id: UUID, event_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    event = service.event(str(library_id), str(event_id), library_scope=True)
    _, preferred, targets = service.archive_correction_options(event, allow_open_chat=True)
    return {"destinations": [{"id": item.id, "kind": item.library_kind, "name": item.name,
                              "preferred": item.id == preferred} for item in targets]}


@router.post("/{library_id}/events/{event_id}/archive-destination", response_model=EventResponse)
def correct_archive(library_id: UUID, event_id: UUID, payload: ArchiveCorrection, service: ServiceDependency):
    if payload.seal_current:
        return TurnService(service).seal_and_move_chat(str(library_id), str(event_id), str(payload.library_id),
                                                       payload.expected_updated_at)
    return service.correct_archive(str(library_id), str(event_id), str(payload.library_id), payload.expected_updated_at)


@bindings_router.get("/{session_id}", response_model=SessionLibraryResponse)
def get_session_library(session_id: NativeSessionId, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return service.session_library(str(session_id))


@bindings_router.get("/{session_id}/options")
def binding_options(session_id: NativeSessionId, service: ServiceDependency, response: Response):
    """Preview compatible targets. The PUT still checks the binding and stream under its write lock."""
    response.headers["Cache-Control"] = "no-store"
    binding = service.session_library(str(session_id))
    locked = service.repository.stream(binding.library.id, binding.session_id) is not None
    choices = [] if locked else [
        LibraryResponse.model_validate(library) for library in service.libraries()
        if library.library_kind in ("project", "custom") and library.root_path in (None, binding.workspace_root)
    ]
    return {**binding.model_dump(), "locked": locked, "libraries": choices}


@bindings_router.put("/{session_id}", response_model=SessionLibraryResponse)
def put_session_library(session_id: NativeSessionId, payload: SessionLibraryPut, service: ServiceDependency):
    return service.bind_session_library(str(session_id), payload)


@bindings_router.get("/{session_id}/prompts/{request_id}", response_model=PromptLibraryResponse)
def get_prompt_library(session_id: NativeSessionId, request_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return service.prompt_library(str(session_id), str(request_id))


@bindings_router.put("/{session_id}/prompts/{request_id}", response_model=PromptLibraryResponse)
def put_prompt_library(session_id: NativeSessionId, request_id: UUID, payload: PromptLibraryPut, service: ServiceDependency):
    return service.select_prompt_library(str(session_id), str(request_id), str(payload.library_id))


@bindings_router.get("/{session_id}/intents/{request_id}", response_model=PromptIntentResponse)
def get_prompt_intent(session_id: NativeSessionId, request_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    row = service.prompt_intent(str(session_id), str(request_id))
    return PromptIntentResponse(session_id=row.session_id, request_id=row.request_id, intent=row.intent)


@bindings_router.put("/{session_id}/intents/{request_id}", response_model=PromptIntentResponse)
def put_prompt_intent(session_id: NativeSessionId, request_id: UUID, payload: PromptIntentPut, service: ServiceDependency):
    row = service.save_prompt_intent(str(session_id), str(request_id), payload.intent)
    return PromptIntentResponse(session_id=row.session_id, request_id=row.request_id, intent=row.intent)


def bound_library(session_id: NativeSessionId, service: ServiceDependency, request: Request, response: Response) -> tuple[str, str]:
    """Derive scope from the binding or an explicit prompt receipt before loading evidence."""
    response.headers["Cache-Control"] = "no-store"
    prefix = f"/session-library-bindings/{session_id}"
    request_id = request.path_params.get("request_id")
    if request_id is None:
        binding = service.session_library(str(session_id))
        chat_intent = request.path_params.get("intent_id")
        if chat_intent is not None:
            require_chat_intent(service, session_id, chat_intent)
            chat = service.chat_library()
            return chat.id, f"{prefix}/chat/{chat_intent}"
        library = binding.library
        if library.kind not in ("project", "custom"):
            raise EngineeringNotFoundError("This session has no searchable project library.")
        return library.id, prefix
    try:
        request_uuid = UUID(request_id)
    except ValueError as error:
        raise EngineeringNotFoundError("Prompt was not found in this session.") from error
    library = service.prompt_library(str(session_id), str(request_uuid)).library
    if library.kind not in ("project", "custom", "chat"):
        raise EngineeringNotFoundError("This prompt has no searchable library.")
    return library.id, f"{prefix}/prompts/{request_uuid}"


BoundLibrary = Annotated[tuple[str, str], Depends(bound_library)]
bound_reads = APIRouter()


@bound_reads.post("/event-usage", status_code=204)
def observe_library_read(session_id: NativeSessionId, payload: UsageBatch, service: ServiceDependency, scope: BoundLibrary):
    if any(not isinstance(item, ToolObservation) or item.session_id != str(session_id)
           or item.kind not in ("summary_read", "source_read") or item.submitted for item in payload.observations):
        raise HTTPException(422, "Expected read receipts for the current bound session.")
    return write_usage(scope[0], payload, service, library_scope=True)


@bound_reads.get("/search", response_model=EventSearchResponse)
def search_library(query: Annotated[SearchQuery, Query()], service: ServiceDependency, scope: BoundLibrary, request: Request):
    library, source_base = scope
    fixed = query.model_copy(update={"status": "active", "phase": "sealed"})
    retrieval = RetrievalService(service, library_scope=True)
    if library_event_vector_search_enabled():
        return search_with_summary_vectors(retrieval, library, fixed, source_base, SessionLocal,
            getattr(request.app.state, "vector_index", None), getattr(request.app.state, "vector_query_encoder", None))
    return retrieval.search(library, fixed, source_base=source_base)


def readable_event(service: ServiceDependency, library: str, event_id: UUID):
    event = service.event(library, str(event_id), library_scope=True)
    if event.status != "active" or event.phase != "sealed":
        raise EngineeringNotFoundError("Event is not in searchable history.")
    return event


@bound_reads.get("/events/{event_id}", response_model=EventResponse)
def library_event(event_id: UUID, service: ServiceDependency, scope: BoundLibrary):
    return readable_event(service, scope[0], event_id)


@bound_reads.get("/events/{event_id}/records", response_model=list[RecordResponse])
def library_records(event_id: UUID, service: ServiceDependency, scope: BoundLibrary, limit: PageLimit = 50, offset: PageOffset = 0):
    library, _ = scope
    event = readable_event(service, library, event_id)
    return service.repository.records(library, event.id, limit, offset)


@bound_reads.get("/events/{event_id}/turns/{source_session}/{end_seq}", response_model=TurnLookupResponse,
                 response_model_exclude_unset=True)
def library_turn(event_id: UUID, source_session: SessionPath, end_seq: EndPath, service: ServiceDependency,
                 scope: BoundLibrary, q: Annotated[Label | None, Query(max_length=200)] = None):
    library, _ = scope
    event = readable_event(service, library, event_id)
    retrieval = RetrievalService(service, library_scope=True)
    turn = retrieval.turn(library, event.id, source_session, end_seq)
    details = TurnLookupResponse.model_validate(turn)
    if q is not None:
        details.source_anchor = retrieval.source_anchor(turn, q)
    return details


@bound_reads.get("/events/{event_id}/turns/{source_session}/{end_seq}/records", response_model=list[RecordResponse])
def library_turn_records(event_id: UUID, source_session: SessionPath, end_seq: EndPath, service: ServiceDependency,
                         scope: BoundLibrary, limit: PageLimit = 50, offset: PageOffset = 0):
    library, _ = scope
    event = readable_event(service, library, event_id)
    return RetrievalService(service, library_scope=True).records(library, event.id, source_session, end_seq, limit, offset)


bindings_router.include_router(bound_reads, prefix="/{session_id}")
bindings_router.include_router(bound_reads, prefix="/{session_id}/prompts/{request_id}")
bindings_router.include_router(bound_reads, prefix="/{session_id}/chat/{intent_id}")


def require_chat_intent(service: ServiceDependency, session_id: NativeSessionId, intent_id: str):
    try:
        identity = str(UUID(intent_id))
    except ValueError as error:
        raise EngineeringNotFoundError("Prompt was not found in this session.") from error
    if service.prompt_intent(str(session_id), identity).intent != "chat":
        raise EngineeringNotFoundError("This prompt is not allowed to search Chat.")


@bindings_router.get("/{session_id}/chat/{intent_id}", response_model=PromptLibraryResponse)
def get_chat_search_library(session_id: NativeSessionId, intent_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    binding = service.session_library(str(session_id))
    require_chat_intent(service, session_id, str(intent_id))
    chat = service.chat_library()
    return PromptLibraryResponse(session_id=binding.session_id, request_id=str(intent_id), workspace_root=binding.workspace_root,
                                 library=LibraryResponse.model_validate(chat))


def archive_scope(session_id: NativeSessionId, service: ServiceDependency, response: Response) -> tuple[TurnService, str, str]:
    response.headers["Cache-Control"] = "no-store"
    identity = str(session_id)
    library = service.session_library(identity).library.id
    return TurnService(service, bound_session=identity), library, identity


BoundArchive = Annotated[tuple[TurnService, str, str], Depends(archive_scope)]


@bindings_router.get("/{session_id}/archive", response_model=StreamResponse)
def library_archive_state(scope: BoundArchive):
    service, library, session = scope
    return service.state(library, session)


@bindings_router.get("/{session_id}/archive/progress", response_model=ArchiveProgress)
def session_archive_progress(scope: BoundArchive):
    service, library, session = scope
    return service.progress(library, session)


@bindings_router.post("/{session_id}/archive/plan", response_model=StreamResponse)
def library_archive_plan(scope: BoundArchive, payload: ArchivePlan):
    service, library, session = scope
    return service.state(library, session, request_id=str(payload.request_id) if payload.request_id else None)


@bindings_router.get("/{session_id}/archive/turns/{end_seq}", response_model=ReceiptResponse)
def library_archive_receipt(scope: BoundArchive, end_seq: EndPath):
    service, library, session = scope
    return service.receipt(library, session, end_seq)


@bindings_router.post("/{session_id}/archive/turns", response_model=ReceiptResponse)
def library_archive_turn(scope: BoundArchive, payload: TurnApply):
    service, library, session = scope
    result = service.apply(library, session, payload)
    if result.status == "deleted":
        raise HTTPException(410, "The archived event was deleted; this turn will not be replayed.")
    return result


@bindings_router.post("/{session_id}/archive/close", response_model=EventResponse)
def library_archive_close(scope: BoundArchive, payload: StreamClose):
    service, library, session = scope
    return service.close(library, session, payload)
