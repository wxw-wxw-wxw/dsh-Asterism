from hashlib import sha256
from uuid import UUID

from pydantic import ValidationError
from sqlalchemy import select

from app.models.event_stream import EventStream, TurnReceipt
from app.schemas.engineering import EventCreate, EventSeal, EventSummary, RecordBatch, WorkingSummaryUpdate, as_utc, json_identity
from app.schemas.turns import ArchiveProgress, ReceiptResponse, StreamClose, StreamResponse, TurnApply
from app.services.engineering import (EngineeringConflictError, EngineeringNotFoundError, EngineeringService,
                                      canonical_root, check_event_version)
from app.services.retrieval import make_turn_search


class TurnService:
    """Atomic episode transitions. No model or network operation runs in the transaction."""

    def __init__(self, core: EngineeringService, *, bound_session: str | None = None) -> None:
        self.core = core
        self.repository = core.repository
        self.bound_session = bound_session

    def owner(self, project_id: str, session_id: str):
        if self.bound_session is None:
            return self.core.project(project_id), None
        binding = self.core.session_library(self.bound_session)
        if session_id != self.bound_session or binding.library.id != project_id or binding.library.kind not in ("project", "custom"):
            raise EngineeringNotFoundError("Archive scope differs from this session's bound library.")
        return self.core.library(project_id), binding.workspace_root

    def event(self, project_id: str, event_id: str):
        return self.core.event(project_id, event_id, library_scope=self.bound_session is not None)

    def archive_ids(self, project_id: str) -> tuple[str, ...]:
        chat = self.repository.chat_library() if self.bound_session is not None else None
        return (project_id, chat.id) if chat is not None else (project_id,)

    def archive_destination(self, ids: tuple[str, ...], session_id: str, request_id: str | None) -> str:
        decision = self.repository.prompt_intent(session_id, request_id) if len(ids) > 1 and request_id else None
        return ids[1] if decision is not None and decision.intent == "chat" else ids[0]

    @staticmethod
    def human_request(payload: TurnApply) -> str | None:
        humans = [event["data"]["source"] for event in payload.events if event["type"] == "user/message"
                  and isinstance(event["data"], dict) and isinstance(event["data"].get("source"), dict)
                  and event["data"]["source"].get("kind") == "user"]
        if len(humans) != 1 or not isinstance(humans[0].get("rpcId"), str):
            return None
        try:
            return str(UUID(humans[0]["rpcId"]))
        except ValueError:
            return None

    def state(self, project_id: str, session_id: str, *, request_id: str | None = None) -> StreamResponse:
        self.owner(project_id, session_id)
        ids = self.archive_ids(project_id)
        destination = self.archive_destination(ids, session_id, request_id)
        stream = self.repository.latest_archive_stream(ids, session_id)
        current = (self.event(destination, stream.current_event_id)
                   if stream and stream.project_id == destination and stream.current_event_id else None)
        return StreamResponse(project_id=destination, session_id=session_id,
                              last_end_seq=stream.last_end_seq if stream else -1, current_event=current)

    def progress(self, project_id: str, session_id: str) -> ArchiveProgress:
        """Follow the last accepted turn, including Chat, independently of the next intent."""
        self.owner(project_id, session_id)
        ids = self.archive_ids(project_id)
        stream = self.repository.latest_archive_stream(ids, session_id)
        info = ArchiveProgress(session_id=session_id, bound_library_id=project_id)
        if not stream or stream.last_end_seq < 0:
            return info
        receipt = self.archive_receipt(ids, session_id, stream.last_end_seq)
        if not receipt or receipt.status != "accepted" or not receipt.event_id:
            return info
        info.last_end_seq = receipt.end_seq
        info.written_at = as_utc(receipt.created_at)
        event = self.event(receipt.project_id, receipt.event_id)
        if event.status != "active":
            return info
        info.event_id = event.id
        info.library_id = event.project_id
        info.library_name = self.core.library(event.project_id).name
        info.title = event.title
        info.updated_at = as_utc(event.updated_at)
        info.phase = event.phase
        if event.phase == "sealed":
            info.vector = self.core.vector_index_status(event.project_id, event.id).state
        elif stream.project_id == event.project_id and stream.current_event_id == event.id:
            info.can_close = True
        return info

    def event_progress(self, library_id: str, event_id: str) -> ArchiveProgress:
        """An older timeline entry must never resolve to a newer event on its stream."""
        event = self.core.event(library_id, event_id, library_scope=True)
        info = ArchiveProgress(event_id=event_id, library_id=library_id, phase=event.phase,
                               updated_at=as_utc(event.updated_at))
        if event.phase == "sealed":
            info.vector = self.core.vector_index_status(library_id, event_id).state
            return info
        sources = self.repository.archive_source_sessions(library_id, event_id)
        if len(sources) == 1 and event.status == "active":
            session = next(iter(sources))
            binding = self.repository.session_library(session)
            if binding and self.repository.records_belong_to_session(library_id, event_id, session):
                progress = TurnService(self.core, bound_session=session).progress(binding.library_id, session)
                if progress.event_id == event_id and progress.library_id == library_id:
                    return progress
        return info

    @staticmethod
    def response(receipt: TurnReceipt) -> ReceiptResponse:
        return ReceiptResponse.model_validate(receipt, from_attributes=True)

    def receipt(self, project_id: str, session_id: str, end_seq: int) -> ReceiptResponse:
        self.owner(project_id, session_id)
        receipt = self.archive_receipt(self.archive_ids(project_id), session_id, end_seq)
        if receipt is None:
            raise EngineeringNotFoundError("Turn receipt was not found.")
        return self.response(receipt)

    def archive_receipt(self, ids: tuple[str, ...], session_id: str, end_seq: int) -> TurnReceipt | None:
        return next((row for library_id in ids
                     if (row := self.repository.receipt(library_id, session_id, end_seq)) is not None), None)

    @staticmethod
    def working(event) -> EventSummary:
        try:
            return EventSummary.model_validate_json(event.working_summary or "")
        except ValidationError as error:
            raise EngineeringConflictError("The current event has no valid structured working summary.") from error

    def seal_current(self, project_id: str, event_id: str):
        event = self.event(project_id, event_id)
        return self.core.seal(project_id, event_id, EventSeal(summary=self.working(event),
            expected_record_count=self.repository.record_count(project_id, event_id)), library_scope=self.bound_session is not None)

    def seal_and_move_chat(self, library_id: str, event_id: str, destination_id: str, expected_updated_at):
        """An explicit human confirmation covers both changes or neither."""
        with self.repository.write():
            event = self.core.event(library_id, event_id, library_scope=True)
            check_event_version(event, expected_updated_at)
            if event.phase != "open" or library_id != self.core.chat_library().id:
                raise EngineeringConflictError("Only a current Chat event can be sealed and moved.")
            session, _, targets = self.core.archive_correction_options(event, allow_open_chat=True)
            if not any(target.id == destination_id for target in targets):
                raise EngineeringConflictError("The proposed library is not eligible.")
            bound = self.core.session_library(session).library.id
            sealed = TurnService(self.core, bound_session=session).close(
                bound, session, StreamClose(expected_current_event_id=event_id))
            return self.core.correct_archive(library_id, event_id, destination_id, as_utc(sealed.updated_at))

    def apply(self, project_id: str, session_id: str, payload: TurnApply) -> ReceiptResponse:
        document = payload.model_dump(mode="json")
        # Legacy requests did not contain retrieval. Preserve their persisted hashes.
        if document["analysis"]["retrieval"] is None:
            del document["analysis"]["retrieval"]
        if document["expected_archive_library_id"] is None:
            del document["expected_archive_library_id"]
        digest = sha256(json_identity(document).encode("utf-8")).hexdigest()
        start, end = payload.events[0]["seq"], payload.events[-1]["seq"]
        with self.repository.write():
            project, workspace = self.owner(project_id, session_id)
            if payload.source_header["id"] != session_id:
                raise EngineeringConflictError("Source session differs from the stream.")
            if workspace is not None and canonical_root(payload.source_header["cwd"]) != workspace:
                raise EngineeringConflictError("Source workspace differs from the session binding.")
            ids = self.archive_ids(project_id)
            previous = self.archive_receipt(ids, session_id, end)
            if previous:
                if previous.status != "deleted" and previous.request_hash != digest:
                    raise EngineeringConflictError("This turn was already accepted with different content.")
                return self.response(previous)
            if (workspace is None and not project.capture_enabled) or as_utc(project.updated_at) != payload.project_revision:
                raise EngineeringConflictError("Project recording changed; this analysis was not applied.")
            recording_session = session_id if workspace is not None else None
            if payload.expected_archive_library_id is not None:
                if workspace is None:
                    raise EngineeringConflictError("Intent routing requires a session library binding.")
                project_id = self.archive_destination(ids, session_id, self.human_request(payload))
                if payload.expected_archive_library_id != project_id:
                    raise EngineeringConflictError("The archive destination changed since analysis was prepared.")
            if workspace is not None and self.repository.has_foreign_turn_receipt(project_id, session_id, start, end):
                raise EngineeringConflictError("This native turn already has an archive receipt in another library.")
            latest = self.repository.latest_archive_stream(ids, session_id)
            last_end = latest.last_end_seq if latest else -1
            if payload.expected_previous_end_seq != last_end or start <= last_end:
                raise EngineeringConflictError("Stream changed since this analysis was prepared.")
            if latest is not None and latest.project_id != project_id and latest.current_event_id is not None:
                # A route change ends the previous episode. Any later validation failure rolls the seal back.
                self.seal_current(latest.project_id, latest.current_event_id)
            stream = self.repository.stream(project_id, session_id)
            if stream is None:
                stream = EventStream(project_id=project_id, session_id=session_id, last_end_seq=-1)
                self.repository.add(stream)
            if stream.current_event_id != payload.expected_current_event_id:
                raise EngineeringConflictError("Stream changed since this analysis was prepared.")
            current = self.event(project_id, stream.current_event_id) if stream.current_event_id else None
            if current and (current.phase != "open" or current.status != "active"
                            or as_utc(current.updated_at) != payload.expected_event_updated_at):
                raise EngineeringConflictError("Current event changed since this analysis was prepared.")
            action = payload.analysis.action
            if (current is None and action != "start") or (current is not None and action == "start"):
                raise EngineeringConflictError("Analysis action does not match the stream.")
            sealed_id = None
            if action == "switch":
                sealed_id = current.id
                self.seal_current(project_id, current.id)
            if action in ("start", "switch"):
                target = self.core.create_event(project_id, EventCreate(title=payload.analysis.title,
                    event_type=payload.analysis.event_type), library_scope=workspace is not None,
                    recording_session=recording_session)
            else:
                target = current
                if target.title != payload.analysis.title or target.event_type != payload.analysis.event_type:
                    raise EngineeringConflictError("Continuing analysis cannot replace event metadata.")
            self.core.append_records(project_id, target.id, RecordBatch(source_header=payload.source_header, events=payload.events),
                                     bound_workspace=workspace, recording_session=recording_session)
            self.core.update_working_summary(project_id, target.id,
                WorkingSummaryUpdate(text=payload.analysis.summary.model_dump_json()), library_scope=workspace is not None)
            stream.current_event_id = target.id
            stream.last_end_seq = end
            receipt = TurnReceipt(project_id=project_id, session_id=session_id, start_seq=start, end_seq=end,
                                  request_hash=digest, event_id=target.id, sealed_event_id=sealed_id, status="accepted")
            self.repository.add(receipt)
            self.repository.session.add(make_turn_search(project_id, target.id, session_id,
                                                        payload.events, payload.analysis.retrieval))
        return self.response(receipt)

    def close(self, project_id: str, session_id: str, payload: StreamClose):
        with self.repository.write():
            self.owner(project_id, session_id)
            if self.bound_session is not None:
                ids = self.archive_ids(project_id)
                latest = self.repository.latest_archive_stream(ids, session_id)
                if latest is not None and latest.current_event_id == payload.expected_current_event_id:
                    project_id = latest.project_id
                else:
                    known_library = self.repository.session.scalar(select(TurnReceipt.project_id).where(
                        TurnReceipt.project_id.in_(ids), TurnReceipt.session_id == session_id,
                        TurnReceipt.event_id == payload.expected_current_event_id).limit(1))
                    project_id = known_library or project_id
            stream = self.repository.stream(project_id, session_id)
            if stream is None:
                raise EngineeringNotFoundError("Stream was not found.")
            if stream.current_event_id != payload.expected_current_event_id:
                # Lost-response retry is allowed only for this stream's own sealed event.
                event = self.event(project_id, payload.expected_current_event_id)
                known = self.repository.session.scalar(select(TurnReceipt).where(
                    TurnReceipt.project_id == project_id, TurnReceipt.session_id == session_id,
                    TurnReceipt.event_id == event.id,
                ).limit(1))
                if stream.current_event_id is None and event.phase == "sealed" and known:
                    return event
                raise EngineeringConflictError("The current event changed before manual close.")
            # A new turn can extend the same event while the confirmation panel is open.
            if payload.expected_updated_at is not None:
                event = self.event(project_id, stream.current_event_id)
                check_event_version(event, payload.expected_updated_at)
                if event.status != "active" or event.phase != "open":
                    raise EngineeringConflictError("This event is no longer open.")
                if not self.repository.records_belong_to_session(project_id, event.id, session_id):
                    raise EngineeringConflictError("This event has multiple or unknown sources.")
            return self.seal_current(project_id, stream.current_event_id)
