import os
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from typing import get_args

from app.config import library_event_vector_search_enabled
from app.models.engineering import EngineeringEvent, EventRecord, Project, PromptIntent, PromptLibrarySelection, SessionLibraryBinding, new_id
from app.models.event_vector_job import VECTOR_INPUT_FORMAT, EventVectorJob, EventVectorJobClaim, VectorFailureStage
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import EmbeddingSpace
from app.schemas.engineering import (
    EventCreate, EventSeal, EventUpdate, EventVectorIndexStatus, ProjectCreate, ProjectUpdate,
    RecordBatch, RecordReceipt, WorkingSummaryUpdate, as_utc, json_identity, render_event_vector_input, source_time,
)
from app.schemas.libraries import LibraryCreate, LibraryRename, LibraryResponse, PromptLibraryResponse, SessionLibraryPut, SessionLibraryResponse


class EngineeringNotFoundError(Exception):
    """The requested object is absent from the caller's explicit project scope."""


class EngineeringConflictError(Exception):
    """A write would replace fixed evidence or violate a lifecycle boundary."""


class EngineeringValidationError(Exception):
    """A binding or source does not meet the local storage contract."""


@dataclass(frozen=True)
class ClaimedVectorJob:
    job_id: str
    project_id: str
    event_id: str
    input_format: str
    input_sha256: str
    space: EmbeddingSpace
    token: str
    expires_at: datetime


def canonical_root(path: str, *, require_directory: bool = False) -> str:
    try:
        root = Path(path)
        if not root.is_absolute() or (require_directory and not root.is_dir()):
            raise ValueError
        return os.path.normcase(str(root.resolve(strict=require_directory)))
    except (OSError, ValueError) as error:
        raise EngineeringValidationError("Project binding requires a valid absolute directory.") from error


def check_event_version(event: EngineeringEvent, expected_updated_at: datetime | None) -> None:
    """Compare the version while the caller holds the SQLite write reservation."""
    if expected_updated_at is not None and as_utc(event.updated_at) != expected_updated_at:
        raise EngineeringConflictError("Event changed after it was loaded.")


def checked_vector_input(event: EngineeringEvent, job: EventVectorJob) -> str:
    """Read the sealed input only when it still matches the job's fingerprint."""
    if event.phase != "sealed" or event.summary is None or job.input_format != VECTOR_INPUT_FORMAT:
        raise EngineeringConflictError("The vector job input format or sealed summary is unavailable.")
    input_text = render_event_vector_input(event.title, event.summary)
    if sha256(input_text.encode("utf-8")).hexdigest() != job.input_sha256:
        raise EngineeringConflictError("The sealed input does not match the vector job fingerprint.")
    return input_text


def supports_event_vectors(project: Project) -> bool:
    return (project.library_kind == "project" and project.root_path is not None
            or library_event_vector_search_enabled() and project.library_kind in ("project", "custom"))


class EngineeringService:
    """Shared event operations; no model, network call, or context injection."""

    def __init__(self, repository: EngineeringRepository) -> None:
        self.repository = repository

    def project(self, project_id: str) -> Project:
        project = self.repository.get_project(project_id)
        if project is None or project.library_kind != "project" or project.root_path is None:
            raise EngineeringNotFoundError("Project was not found.")
        return project

    def projects(self) -> list[Project]:
        return self.repository.libraries(bound_projects_only=True)

    def library(self, library_id: str) -> Project:
        library = self.repository.get_project(library_id)
        if library is None:
            raise EngineeringNotFoundError("Library was not found.")
        return library

    def libraries(self) -> list[Project]:
        return self.repository.libraries()

    def chat_library(self) -> Project:
        chat = self.repository.chat_library()
        if chat is None:
            raise EngineeringNotFoundError("Chat library was not found.")
        return chat

    def prompt_intent(self, session_id: str, request_id: str) -> PromptIntent:
        self.session_library(session_id)
        result = self.repository.prompt_intent(session_id, request_id)
        if result is None:
            raise EngineeringNotFoundError("This prompt has no intent decision.")
        return result

    def save_prompt_intent(self, session_id: str, request_id: str, intent: str) -> PromptIntent:
        with self.repository.write():
            self.session_library(session_id)
            existing = self.repository.prompt_intent(session_id, request_id)
            if existing is not None:
                return existing
            result = PromptIntent(session_id=session_id, request_id=request_id, intent=intent)
            self.repository.add(result)
            return result

    def create_library(self, payload: LibraryCreate) -> Project:
        with self.repository.write():
            library = Project(name=payload.name, library_kind=payload.kind)
            self.repository.add(library)
        return library

    def rename_library(self, library_id: str, payload: LibraryRename) -> Project:
        """Compare the display name under the writer lock. updated_at gates turn capture."""
        with self.repository.write():
            library = self.library(library_id)
            if library.library_kind not in ("project", "custom"):
                raise EngineeringConflictError("System libraries cannot be renamed.")
            if library.name != payload.expected_name:
                raise EngineeringConflictError("The library name changed. Refresh before renaming.")
            # SessionLibraryBinding.created_library_name identifies the original enrollment request.
            library.name = payload.name
        return library

    def session_library(self, session_id: str) -> SessionLibraryResponse:
        binding = self.repository.session_library(session_id)
        if binding is None:
            raise EngineeringNotFoundError("This session has no library binding.")
        return self._session_library_view(binding)

    def _session_library_view(self, binding: SessionLibraryBinding) -> SessionLibraryResponse:
        library = LibraryResponse.model_validate(self.library(binding.library_id))
        # A session binding grants recording independently of the legacy project capture flag.
        return SessionLibraryResponse(session_id=binding.session_id, workspace_root=binding.workspace_root,
                                      library=library.model_copy(update={"capture_enabled": True}))

    def bind_session_library(self, session_id: str, payload: SessionLibraryPut) -> SessionLibraryResponse:
        workspace = canonical_root(payload.workspace_root, require_directory=True)
        with self.repository.write():
            binding = self.repository.session_library(session_id)
            expected = payload.expected_library_id
            if binding is not None:
                if binding.workspace_root != workspace:
                    raise EngineeringConflictError("This session belongs to a different workspace.")
                # Automatic enrollment never undoes an explicit per-session choice.
                if expected is None:
                    if (payload.workspace_library_name is not None or binding.library_id == str(payload.library_id)
                            or payload.new_library_name is not None and binding.created_library_name == payload.new_library_name):
                        return self._session_library_view(binding)
                    raise EngineeringConflictError("This session already has a different library binding.")
                if binding.library_id != str(expected) or self.repository.stream(binding.library_id, session_id):
                    raise EngineeringConflictError("This binding changed or has an archive stream.")
            elif expected is not None:
                raise EngineeringConflictError("This session is not bound.")

            if payload.workspace_library_name is not None:
                # The existing unique root and SQLite writer reservation serialize simultaneous first sessions.
                library = self.repository.project_at(workspace)
                if library is None:
                    library = Project(name=payload.workspace_library_name, root_path=workspace)
                    self.repository.add(library)
            elif payload.library_id is not None:
                library = self.library(str(payload.library_id))
                if library.library_kind not in ("project", "custom") or library.root_path not in (None, workspace):
                    raise EngineeringConflictError("This library cannot bind to the session workspace.")
            else:
                library = self.create_library(LibraryCreate(name=payload.new_library_name, kind="project"))
            if binding is None:
                binding = SessionLibraryBinding(session_id=session_id, workspace_root=workspace)
            binding.library_id = library.id
            binding.created_library_name = payload.new_library_name
            self.repository.add(binding)
            return self._session_library_view(binding)

    def prompt_library(self, session_id: str, request_id: str) -> PromptLibraryResponse:
        binding = self.session_library(session_id)
        selection = self.repository.prompt_library(session_id, request_id)
        if selection is None:
            raise EngineeringNotFoundError("This prompt has no library selection.")
        return PromptLibraryResponse(session_id=session_id, request_id=request_id, workspace_root=binding.workspace_root,
                                     library=LibraryResponse.model_validate(self.library(selection.library_id)))

    def select_prompt_library(self, session_id: str, request_id: str, library_id: str) -> PromptLibraryResponse:
        with self.repository.write():
            self.session_library(session_id)
            selection = self.repository.prompt_library(session_id, request_id)
            if selection is None:
                if self.library(library_id).library_kind not in ("project", "custom", "chat"):
                    raise EngineeringConflictError("This library cannot be searched by a prompt.")
                self.repository.add(PromptLibrarySelection(session_id=session_id, request_id=request_id, library_id=library_id))
            elif selection.library_id != library_id:
                raise EngineeringConflictError("This prompt already has a different library selection.")
            return self.prompt_library(session_id, request_id)

    def create_project(self, payload: ProjectCreate) -> Project:
        root = canonical_root(payload.root_path, require_directory=True)
        with self.repository.write():
            if self.repository.project_at(root) is not None:
                raise EngineeringConflictError("This directory is already bound to a project.")
            project = Project(name=payload.name, root_path=root, capture_enabled=payload.capture_enabled)
            self.repository.add(project)
        return project

    def update_project(self, project_id: str, payload: ProjectUpdate) -> Project:
        with self.repository.write():
            project = self.project(project_id)
            changes = payload.model_dump(exclude_unset=True)
            for field, value in changes.items():
                setattr(project, field, value)
            if changes:
                project.updated_at = utc_now()
        return project

    def event(self, project_id: str, event_id: str, *, library_scope: bool = False) -> EngineeringEvent:
        if library_scope:
            self.library(project_id)
        else:
            self.project(project_id)
        event = self.repository.get_event(project_id, event_id)
        if event is None:
            raise EngineeringNotFoundError("Event was not found in this project.")
        return event

    def vector_index_status(self, project_id: str, event_id: str) -> EventVectorIndexStatus:
        row = self.repository.vector_index_status(project_id, event_id)
        if row is None:
            raise EngineeringNotFoundError("Event was not found in this project.")
        state, stage = row
        failure_stage = stage if state == "failed" and stage in get_args(VectorFailureStage) else None
        return EventVectorIndexStatus(project_id=project_id, event_id=event_id,
                                      state=state or "not_registered", failure_stage=failure_stage)

    def events(self, project_id: str, status: str, phase: str | None, limit: int, offset: int) -> list[EngineeringEvent]:
        self.project(project_id)
        return self.repository.events(project_id, status, phase, limit, offset)

    def create_event(self, project_id: str, payload: EventCreate, *, library_scope: bool = False,
                     recording_session: str | None = None) -> EngineeringEvent:
        with self.repository.write():
            project = self.library(project_id) if library_scope else self.project(project_id)
            if not self._recording_enabled(project, recording_session):
                raise EngineeringConflictError("Enable recording for this project before creating events.")
            event = EngineeringEvent(project_id=project_id, title=payload.title, event_type=payload.event_type)
            self.repository.add(event)
        return event

    def _recording_enabled(self, project: Project, recording_session: str | None) -> bool:
        if recording_session is not None:
            library = self.session_library(recording_session).library
            return library.id == project.id or project.library_kind == "chat"
        return project.library_kind != "chat" and project.capture_enabled

    def update_event(self, project_id: str, event_id: str, payload: EventUpdate, *,
                     expected_updated_at: datetime | None = None, library_scope: bool = False) -> EngineeringEvent:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=library_scope)
            check_event_version(event, expected_updated_at)
            changes = payload.model_dump(exclude_unset=True)
            for field, value in changes.items():
                setattr(event, field, value)
            if changes:
                event.updated_at = utc_now()
        return event

    def update_working_summary(self, project_id: str, event_id: str, payload: WorkingSummaryUpdate,
                               *, library_scope: bool = False) -> EngineeringEvent:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=library_scope)
            if event.phase != "open" or event.status != "active":
                raise EngineeringConflictError("Only an active open event has a rolling working summary.")
            event.working_summary = payload.text
            event.updated_at = utc_now()
        return event

    def append_records(self, project_id: str, event_id: str, payload: RecordBatch,
                       *, bound_workspace: str | None = None, recording_session: str | None = None,
                       confirmed_import: bool = False) -> RecordReceipt:
        created = 0
        existing = 0
        record_ids = []
        with self.repository.write():
            library_scope = bound_workspace is not None
            project = self.library(project_id) if library_scope else self.project(project_id)
            event = self.event(project_id, event_id, library_scope=library_scope)
            if canonical_root(payload.source_header["cwd"]) != (bound_workspace if library_scope else project.root_path):
                raise EngineeringConflictError("The source session belongs to another project directory.")
            session_id = payload.source_header["id"]
            if recording_session is not None and recording_session != session_id:
                raise EngineeringConflictError("Recording permission belongs to another session.")
            for raw in payload.events:
                record = self.repository.source(project_id, session_id, raw["seq"])
                if record is not None:
                    if record.event_id != event_id:
                        raise EngineeringConflictError("This source already belongs to another event.")
                    if (
                        json_identity(record.raw_event) != json_identity(raw)
                        or json_identity(record.source_header) != json_identity(payload.source_header)
                    ):
                        raise EngineeringConflictError("An existing source copy cannot be overwritten.")
                    existing += 1
                    record_ids.append(record.id)
                    continue
                if not confirmed_import and not self._recording_enabled(project, recording_session):
                    raise EngineeringConflictError("Project recording is disabled.")
                if event.phase != "open" or event.status != "active":
                    raise EngineeringConflictError("New sources require an active open event.")

                data = raw["data"]
                if raw["type"] == "user/message":
                    message = data
                else:
                    message = data.get("message", {}) if isinstance(data, dict) else {}
                if not isinstance(message, dict):
                    message = {}
                source = message.get("source", {})
                record = EventRecord(
                    project_id=project_id, event_id=event_id,
                    dsh_session_id=session_id, event_seq=raw["seq"], event_type=raw["type"],
                    message_id=message.get("id") if isinstance(message.get("id"), str) else None,
                    role=message.get("role") if isinstance(message.get("role"), str) else None,
                    source_kind=source.get("kind") if isinstance(source, dict) and isinstance(source.get("kind"), str) else None,
                    source_header=payload.source_header, raw_event=raw, occurred_at=source_time(raw),
                )
                self.repository.add(record)
                record_ids.append(record.id)
                created += 1
            if created:
                event.occurred_start_at, event.occurred_end_at = self.repository.source_times(project_id, event_id)
                event.updated_at = utc_now()
            count = self.repository.record_count(project_id, event_id)
        return RecordReceipt(created_count=created, existing_count=existing, record_count=count, record_ids=record_ids)

    def records(self, project_id: str, event_id: str, limit: int, offset: int, *, library_scope: bool = False) -> list[EventRecord]:
        self.event(project_id, event_id, library_scope=library_scope)
        return self.repository.records(project_id, event_id, limit, offset)

    def record(self, project_id: str, event_id: str, record_id: str) -> EventRecord:
        self.event(project_id, event_id)
        record = self.repository.record(project_id, event_id, record_id)
        if record is None:
            raise EngineeringNotFoundError("Source record was not found in this event.")
        return record

    def seal(self, project_id: str, event_id: str, payload: EventSeal, *, library_scope: bool = False) -> EngineeringEvent:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=library_scope)
            count = self.repository.record_count(project_id, event_id)
            if count != payload.expected_record_count:
                raise EngineeringConflictError("Source count differs from the expected archive; event was not sealed.")
            summary = payload.summary.model_dump(mode="json")
            if event.phase == "sealed":
                if json_identity(event.summary) != json_identity(summary):
                    raise EngineeringConflictError("A sealed summary cannot be replaced.")
                return event
            event.summary = summary
            event.working_summary = None
            event.phase = "sealed"
            event.sealed_at = event.updated_at = utc_now()
            self.repository.detach_event(project_id, event_id)
            project = self.library(project_id)
            if supports_event_vectors(project):
                self.register_event_vector(event)
        return event

    def register_event_vector(self, event: EngineeringEvent) -> None:
        """Queue a sealed summary in the caller's event transaction."""
        input_text = render_event_vector_input(event.title, event.summary)
        self.repository.add(EventVectorJob(project_id=event.project_id, event_id=event.id,
                                           input_sha256=sha256(input_text.encode("utf-8")).hexdigest()))

    def claim_next_vector_job(self, project_id: str, space: EmbeddingSpace, *,
                              lease_for: timedelta) -> ClaimedVectorJob | None:
        """Atomically bind a pending job to a model and give one worker an expiring token."""
        if lease_for <= timedelta(0) or len(space.model_key) > 255:
            raise EngineeringValidationError("Vector job claim requires a positive lease and a model key up to 255 characters.")
        with self.repository.write():
            if not supports_event_vectors(self.library(project_id)):
                return None
            now = utc_now()
            selected = self.repository.next_vector_job(project_id, space.model_key, space.dimensions, now)
            if selected is None:
                return None
            job, claim = selected
            if job.model_key is None:
                job.model_key, job.dimensions = space.model_key, space.dimensions
                job.updated_at = now
            token, expires_at = new_id(), now + lease_for
            if claim is None:
                self.repository.session.add(EventVectorJobClaim(job_id=job.id, token=token, expires_at=expires_at))
            else:
                claim.token, claim.expires_at = token, expires_at
            result = ClaimedVectorJob(job_id=job.id, project_id=job.project_id, event_id=job.event_id,
                                      input_format=job.input_format, input_sha256=job.input_sha256, space=space,
                                      token=token, expires_at=expires_at)
        return result

    def vector_job_embedding_input(self, claim: ClaimedVectorJob) -> str:
        """Return only the sealed input after checking the durable lease and input identity."""
        return self._claimed_vector_job(claim)[2]

    def _claimed_vector_job(self, claim: ClaimedVectorJob) -> tuple[EventVectorJob, EventVectorJobClaim, str]:
        source = self.repository.vector_embedding_source(claim.project_id, claim.job_id, claim.event_id)
        if source is None:
            raise EngineeringConflictError("The pending vector job and its sealed source are no longer available.")
        job, lease, event = source
        expires_at = as_utc(lease.expires_at)
        if lease.token != claim.token or expires_at != claim.expires_at or expires_at <= utc_now():
            raise EngineeringConflictError("This vector job claim is no longer current.")
        if (job.model_key, job.dimensions) != (claim.space.model_key, claim.space.dimensions):
            raise EngineeringConflictError("The vector job is bound to a different embedding space.")
        if job.input_format != claim.input_format or job.input_sha256 != claim.input_sha256:
            raise EngineeringConflictError("The sealed input does not match the vector job fingerprint.")
        return job, lease, checked_vector_input(event, job)

    def complete_vector_job(self, claim: ClaimedVectorJob) -> None:
        """Finalize a job after the caller has verified Chroma under the SQLite write reservation."""
        with self.repository.write():
            job, lease, _ = self._claimed_vector_job(claim)
            job.state = "ready"
            job.updated_at = utc_now()
            self.repository.session.delete(lease)

    def record_vector_job_failure(self, project_id: str, job_id: str, *, stage: VectorFailureStage, code: str,
                                  claim_token: str | None = None, verification_pending: bool = False) -> EventVectorJob:
        """Keep a machine-readable failure for retry without storing provider text."""
        if stage not in get_args(VectorFailureStage) or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", code):
            raise EngineeringValidationError("Vector job failure requires a known stage and a short error code.")
        if verification_pending and (stage != "chroma_verify" or claim_token is None):
            raise EngineeringValidationError("Uncertain verification requires the active claim token.")
        with self.repository.write():
            job = self.repository.get_vector_job(project_id, job_id)
            if job is None:
                raise EngineeringNotFoundError("Vector job was not found in this project.")
            if job.state == "ready":
                raise EngineeringConflictError("A ready vector job cannot be marked as failed.")
            now = utc_now()
            if job.model_key is not None or claim_token is not None:
                claim = self.repository.get_vector_job_claim(job_id)
                if claim is None or claim.token != claim_token or as_utc(claim.expires_at) <= now:
                    raise EngineeringConflictError("This vector job claim is no longer current.")
                if not verification_pending:
                    self.repository.session.delete(claim)
            job.state = "pending" if verification_pending else "failed"
            job.last_error_stage = stage
            job.last_error_code = code
            job.last_failed_at = job.updated_at = now
        return job

    def transition(self, project_id: str, event_id: str, *, release: bool,
                   expected_updated_at: datetime | None = None, library_scope: bool = False) -> EngineeringEvent:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=library_scope)
            check_event_version(event, expected_updated_at)
            expected = "active" if release else "released"
            if event.status != expected:
                raise EngineeringConflictError(f"Event must be {expected} before this transition.")
            event.status = "released" if release else "active"
            event.released_at = utc_now() if release else None
            event.updated_at = utc_now()
            if release:
                self.repository.detach_event(project_id, event_id)
        return event

    def archive_correction_options(self, event: EngineeringEvent, *, allow_open_chat: bool = False):
        """Resolve eligible owners for a human move. Do not alter session routing."""
        chat = self.chat_library()
        from_chat = event.project_id == chat.id
        if event.phase != "sealed" and not (allow_open_chat and from_chat):
            raise EngineeringConflictError("Only sealed events can be moved.")
        sessions = self.repository.archive_source_sessions(event.project_id, event.id)
        if len(sessions) != 1:
            raise EngineeringConflictError("Archive correction requires one identifiable source session.")
        session_id = next(iter(sessions))
        binding = self.repository.session_library(session_id)
        if binding is None:
            raise EngineeringConflictError("This event has no eligible original session binding.")
        chat_stream = self.repository.stream(chat.id, session_id)
        if event.phase == "open" and (not chat_stream or chat_stream.current_event_id != event.id):
            raise EngineeringConflictError("The current Chat event changed.")
        # A corrected event in another library can return to Chat. Legacy
        # projects with no Chat stream still require the original binding.
        if not from_chat and event.project_id != binding.library_id and chat_stream is None:
            raise EngineeringConflictError("This event has no Chat source.")
        if not self.repository.records_belong_to_session(event.project_id, event.id, session_id):
            raise EngineeringConflictError("The event contains records outside its source session.")
        if self.repository.has_operation_reference(event.project_id, event.id):
            raise EngineeringConflictError("An existing history operation references this event.")
        preferred = binding.library_id if from_chat else chat.id
        candidates = self.libraries() if from_chat else [chat]
        blocked = self.repository.pending_cleanup_libraries(event.id)
        targets = [library for library in candidates if library.id not in blocked
                   and (not from_chat or library.library_kind in ("project", "custom"))]
        targets.sort(key=lambda library: library.id != preferred)
        return session_id, preferred, targets

    def archive_correction_destination(self, event: EngineeringEvent) -> Project:
        # Keep the original single-destination preview stable for older clients.
        _, preferred, targets = self.archive_correction_options(event)
        if not targets or targets[0].id != preferred:
            raise EngineeringConflictError("The destination is still clearing the previous vector index.")
        return targets[0]

    def correct_archive(self, project_id: str, event_id: str, destination_id: str,
                        expected_updated_at: datetime) -> EngineeringEvent:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=True)
            check_event_version(event, expected_updated_at)
            _, _, targets = self.archive_correction_options(event)
            destination = next((item for item in targets if item.id == destination_id), None)
            if destination is None:
                raise EngineeringConflictError("The proposed library differs from the eligible destination.")
            self.repository.move_sealed_archive(event, destination.id, utc_now())
            if supports_event_vectors(destination):
                self.register_event_vector(event)
        return event

    def delete(self, project_id: str, event_id: str, *, expected_updated_at: datetime | None = None,
               library_scope: bool = False) -> None:
        with self.repository.write():
            event = self.event(project_id, event_id, library_scope=library_scope)
            check_event_version(event, expected_updated_at)
            self.repository.detach_event(project_id, event_id, deleted=True)
            self.repository.delete_event(event)
