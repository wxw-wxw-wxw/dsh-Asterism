from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime

from sqlalchemy import and_, delete, func, or_, select, text, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session, aliased

from app.models.engineering import EngineeringEvent, EventRecord, Project, PromptIntent, PromptLibrarySelection, SessionLibraryBinding
from app.models.context_operation import OperationEventRef
from app.models.event_stream import DeletedSourceRange, EventStream, TurnReceipt
from app.models.event_usage import EventUsage
from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob, EventVectorJobClaim
from app.models.turn_search import TurnSearch
from app.repositories.context_operations import OperationRepository


class EngineeringRepository:
    """Project-scoped storage; every event/source read includes its owning project."""

    def __init__(self, session: Session) -> None:
        self.session = session
        self._writing = False
        self._write_failed = False

    @contextmanager
    def write(self) -> Iterator[None]:
        # Composite turn commands reuse existing operations in this same owner.
        # Inner calls never commit; even a caught inner failure poisons the command.
        if self._writing:
            try:
                yield
                self.session.flush()
            except Exception:
                self._write_failed = True
                raise
            return
        # Reserve the SQLite writer before reading state. Append and seal cannot
        # both pass an old 'open' check and then commit in the opposite order.
        try:
            self._writing = True
            self._write_failed = False
            self.session.execute(text("BEGIN IMMEDIATE"))
            yield
            if self._write_failed:
                raise RuntimeError("An inner engineering operation failed.")
            self.session.commit()
        except Exception:
            self.session.rollback()
            raise
        finally:
            self._writing = False

    def add(self, row: Project | SessionLibraryBinding | PromptLibrarySelection | PromptIntent | EngineeringEvent | EventRecord |
            EventStream | TurnReceipt | EventVectorJob) -> None:
        self.session.add(row)
        self.session.flush()

    def get_project(self, project_id: str) -> Project | None:
        return self.session.get(Project, project_id, populate_existing=True)

    def session_library(self, session_id: str) -> SessionLibraryBinding | None:
        return self.session.get(SessionLibraryBinding, session_id, populate_existing=True)

    def prompt_library(self, session_id: str, request_id: str) -> PromptLibrarySelection | None:
        return self.session.get(PromptLibrarySelection, (session_id, request_id), populate_existing=True)

    def prompt_intent(self, session_id: str, request_id: str) -> PromptIntent | None:
        return self.session.get(PromptIntent, (session_id, request_id), populate_existing=True)

    def chat_library(self) -> Project | None:
        return self.session.scalar(select(Project).where(Project.library_kind == "chat"))

    def project_at(self, root_path: str) -> Project | None:
        return self.session.scalar(select(Project).where(Project.root_path == root_path))

    def libraries(self, *, bound_projects_only: bool = False) -> list[Project]:
        statement = select(Project)
        if bound_projects_only:
            statement = statement.where(Project.library_kind == "project", Project.root_path.is_not(None))
        return list(self.session.scalars(statement.order_by(
            Project.created_at, Project.id,
        ).execution_options(populate_existing=True)))

    def get_event(self, project_id: str, event_id: str) -> EngineeringEvent | None:
        return self.session.scalar(select(EngineeringEvent).where(
            EngineeringEvent.project_id == project_id, EngineeringEvent.id == event_id,
        ).execution_options(populate_existing=True))

    def get_vector_job(self, project_id: str, job_id: str) -> EventVectorJob | None:
        return self.session.scalar(select(EventVectorJob).where(
            EventVectorJob.project_id == project_id, EventVectorJob.id == job_id,
        ).execution_options(populate_existing=True))

    def get_vector_job_claim(self, job_id: str) -> EventVectorJobClaim | None:
        return self.session.get(EventVectorJobClaim, job_id, populate_existing=True)

    def next_vector_cleanup_task(self, project_id: str) -> EventVectorCleanupTask | None:
        """Read the oldest pending target for this project without claiming it."""
        task = EventVectorCleanupTask
        statement = select(task).where(task.project_id == project_id).order_by(
            task.created_at, task.event_id, task.model_key, task.dimensions,
        ).limit(1)
        return self.session.scalar(statement)

    def projects_with_vector_cleanup(self) -> list[str]:
        project_id = EventVectorCleanupTask.project_id
        return list(self.session.scalars(select(project_id).distinct().order_by(project_id)))

    def ready_vector_addresses(self) -> list[tuple[str, str, str, int]]:
        job = EventVectorJob
        statement = select(job.project_id, job.event_id, job.model_key, job.dimensions).where(
            job.state == "ready", job.model_key.is_not(None), job.dimensions.is_not(None),
        ).distinct()
        return [(project, event, model, dimensions) for project, event, model, dimensions in self.session.execute(statement)]

    def projects_with_pending_vectors(self, model_key: str, dimensions: int) -> list[str]:
        job = EventVectorJob
        statement = select(job.project_id).where(job.state == "pending", or_(
            job.model_key.is_(None), and_(job.model_key == model_key, job.dimensions == dimensions),
        )).distinct().order_by(job.project_id)
        return list(self.session.scalars(statement))

    def unindexed_library_events(self, model_key: str, dimensions: int, limit: int) -> list[EngineeringEvent]:
        event, job = EngineeringEvent, EventVectorJob
        registered = select(job.id).where(job.project_id == event.project_id, job.event_id == event.id, or_(
            job.model_key.is_(None), and_(job.model_key == model_key, job.dimensions == dimensions),
        )).exists()
        return list(self.session.scalars(select(event).join(Project, Project.id == event.project_id).where(
            Project.library_kind.in_(("project", "custom")), event.phase == "sealed", event.status == "active",
            event.summary.is_not(None), ~registered,
        ).order_by(event.sealed_at.desc(), event.id).limit(limit)))

    def latest_vector_job(self, project_id: str, event_id: str, model_key: str, dimensions: int) -> EventVectorJob | None:
        job = EventVectorJob
        return self.session.scalar(select(job).where(
            job.project_id == project_id, job.event_id == event_id, job.model_key == model_key, job.dimensions == dimensions,
        ).order_by(job.created_at.desc(), job.id.desc()).limit(1))

    def active_ready_vector_jobs(self, project_id: str, model_key: str, dimensions: int, *,
                                 event_ids: list[str] | None = None) -> list[EventVectorJob]:
        job = EventVectorJob
        candidate = aliased(job)
        newest = select(candidate.id).where(
            candidate.project_id == job.project_id, candidate.event_id == job.event_id,
            candidate.model_key == job.model_key, candidate.dimensions == job.dimensions,
        ).order_by(candidate.created_at.desc(), candidate.id.desc()).limit(1).correlate(job).scalar_subquery()
        statement = select(job).join(EngineeringEvent, (EngineeringEvent.project_id == job.project_id)
                                     & (EngineeringEvent.id == job.event_id)).where(
            job.project_id == project_id, job.model_key == model_key, job.dimensions == dimensions,
            job.state == "ready", job.id == newest, EngineeringEvent.status == "active", EngineeringEvent.phase == "sealed",
        )
        if event_ids is not None:
            statement = statement.where(job.event_id.in_(event_ids))
        return list(self.session.scalars(statement))

    def vector_embedding_source(
        self, project_id: str, job_id: str, event_id: str,
    ) -> tuple[EventVectorJob, EventVectorJobClaim, EngineeringEvent] | None:
        """Read the pending job, its current lease and sealed source in one snapshot."""
        statement = select(EventVectorJob, EventVectorJobClaim, EngineeringEvent).select_from(EventVectorJob).join(
            EventVectorJobClaim, EventVectorJobClaim.job_id == EventVectorJob.id,
        ).join(
            EngineeringEvent, (EngineeringEvent.project_id == EventVectorJob.project_id)
            & (EngineeringEvent.id == EventVectorJob.event_id),
        ).where(
            EventVectorJob.project_id == project_id, EventVectorJob.id == job_id, EventVectorJob.event_id == event_id,
            EventVectorJob.state == "pending", EngineeringEvent.phase == "sealed",
        ).execution_options(populate_existing=True)
        row = self.session.execute(statement).one_or_none()
        return None if row is None else (row[0], row[1], row[2])

    def next_vector_job(self, project_id: str, model_key: str, dimensions: int,
                        now: datetime) -> tuple[EventVectorJob, EventVectorJobClaim | None] | None:
        """Pick one compatible pending job while the caller holds the SQLite writer."""
        bound = aliased(EventVectorJob)
        already_bound = select(bound.id).where(
            bound.project_id == EventVectorJob.project_id, bound.event_id == EventVectorJob.event_id,
            bound.input_format == EventVectorJob.input_format, bound.input_sha256 == EventVectorJob.input_sha256,
            bound.model_key == model_key, bound.dimensions == dimensions,
        ).exists()
        statement = select(EventVectorJob, EventVectorJobClaim).join(
            EngineeringEvent, (EngineeringEvent.project_id == EventVectorJob.project_id)
            & (EngineeringEvent.id == EventVectorJob.event_id),
        ).outerjoin(EventVectorJobClaim, EventVectorJobClaim.job_id == EventVectorJob.id).where(
            EventVectorJob.project_id == project_id, EventVectorJob.state == "pending", EngineeringEvent.phase == "sealed",
            or_(EventVectorJobClaim.job_id.is_(None), EventVectorJobClaim.expires_at <= now),
            or_(and_(EventVectorJob.model_key.is_(None), ~already_bound),
                and_(EventVectorJob.model_key == model_key, EventVectorJob.dimensions == dimensions)),
        ).order_by(EventVectorJob.created_at, EventVectorJob.id).limit(1).execution_options(populate_existing=True)
        row = self.session.execute(statement).one_or_none()
        return None if row is None else (row[0], row[1])

    def vector_index_status(self, project_id: str, event_id: str) -> tuple[str | None, str | None] | None:
        """Read event existence and its latest registered job from one SQLite snapshot."""
        statement = select(EventVectorJob.state, EventVectorJob.last_error_stage).select_from(EngineeringEvent).outerjoin(
            EventVectorJob, (EventVectorJob.project_id == EngineeringEvent.project_id)
            & (EventVectorJob.event_id == EngineeringEvent.id),
        ).where(
            EngineeringEvent.project_id == project_id, EngineeringEvent.id == event_id,
        ).order_by(EventVectorJob.created_at.desc(), EventVectorJob.id.desc()).limit(1)
        row = self.session.execute(statement).one_or_none()
        return None if row is None else (row.state, row.last_error_stage)

    def event_statement(self, project_id: str, status: str, phase: str | None = None, *,
                        newest_first: bool = False, from_time: datetime | None = None,
                        until_time: datetime | None = None):
        query = select(EngineeringEvent).where(EngineeringEvent.project_id == project_id)
        if status != "all":
            query = query.where(EngineeringEvent.status == status)
        if phase is not None:
            query = query.where(EngineeringEvent.phase == phase)
        occurred = func.coalesce(EngineeringEvent.occurred_start_at, EngineeringEvent.created_at)
        if from_time is not None:
            query = query.where(func.coalesce(EngineeringEvent.occurred_end_at, occurred) >= from_time)
        if until_time is not None:
            query = query.where(occurred < until_time)
        order = (occurred.desc(), EngineeringEvent.id.desc()) if newest_first else (occurred, EngineeringEvent.id)
        return query.order_by(*order).execution_options(populate_existing=True)

    def events(self, project_id: str, status: str, phase: str | None, limit: int, offset: int) -> list[EngineeringEvent]:
        return list(self.session.scalars(self.event_statement(project_id, status, phase).offset(offset).limit(limit)))

    def source(self, project_id: str, session_id: str, seq: int) -> EventRecord | None:
        return self.session.scalar(select(EventRecord).where(
            EventRecord.project_id == project_id,
            EventRecord.dsh_session_id == session_id, EventRecord.event_seq == seq,
        ))

    def record(self, project_id: str, event_id: str, record_id: str) -> EventRecord | None:
        return self.session.scalar(select(EventRecord).where(
            EventRecord.project_id == project_id, EventRecord.event_id == event_id,
            EventRecord.id == record_id,
        ))

    def records(self, project_id: str, event_id: str, limit: int, offset: int) -> list[EventRecord]:
        return list(self.session.scalars(select(EventRecord).where(
            EventRecord.project_id == project_id, EventRecord.event_id == event_id,
        ).order_by(EventRecord.dsh_session_id, EventRecord.event_seq)
            .offset(offset).limit(limit)))

    def record_count(self, project_id: str, event_id: str) -> int:
        return self.session.scalar(select(func.count()).select_from(EventRecord).where(
            EventRecord.project_id == project_id, EventRecord.event_id == event_id,
        )) or 0

    def source_times(self, project_id: str, event_id: str) -> tuple:
        return tuple(self.session.execute(select(
            func.min(EventRecord.occurred_at), func.max(EventRecord.occurred_at),
        ).where(EventRecord.project_id == project_id, EventRecord.event_id == event_id)).one())

    def delete_event(self, row: EngineeringEvent) -> None:
        OperationRepository(self.session).purge_for_event(row.project_id, row.id)
        self.queue_event_vector_cleanup(row.project_id, row.id)
        # Older hand-created events have no TurnReceipt. Keep just their source
        # positions so history import cannot reconstruct them after deletion.
        covered = select(TurnReceipt.end_seq).where(
            TurnReceipt.project_id == row.project_id, TurnReceipt.session_id == EventRecord.dsh_session_id,
            TurnReceipt.start_seq <= EventRecord.event_seq, TurnReceipt.end_seq >= EventRecord.event_seq,
        ).exists()
        unreceipted = select(EventRecord.dsh_session_id, EventRecord.event_seq, EventRecord.event_seq).where(
            EventRecord.project_id == row.project_id, EventRecord.event_id == row.id, ~covered)
        self.session.execute(sqlite_insert(DeletedSourceRange).from_select(
            ["session_id", "start_seq", "end_seq"], unreceipted).on_conflict_do_nothing())
        self.session.delete(row)

    def queue_event_vector_cleanup(self, project_id: str, event_id: str) -> None:
        # A write may have reached Chroma without a ready commit. Preserve every bound space before the cascade.
        job = EventVectorJob
        spaces = select(job.project_id, job.event_id, job.model_key, job.dimensions, func.current_timestamp()).where(
            job.project_id == project_id, job.event_id == event_id,
            EventVectorJob.model_key.is_not(None),
        ).distinct()
        self.session.execute(sqlite_insert(EventVectorCleanupTask).from_select(
            ["project_id", "event_id", "model_key", "dimensions", "created_at"], spaces,
        ).on_conflict_do_nothing())

    def archive_source_sessions(self, project_id: str, event_id: str) -> set[str]:
        return set(self.session.scalars(select(TurnReceipt.session_id).where(TurnReceipt.project_id == project_id,
            TurnReceipt.event_id == event_id, TurnReceipt.status == "accepted").distinct()))

    def records_belong_to_session(self, project_id: str, event_id: str, session_id: str) -> bool:
        sources = select(EventRecord.dsh_session_id).where(EventRecord.project_id == project_id,
            EventRecord.event_id == event_id).distinct()
        return set(self.session.scalars(sources)) == {session_id}

    def has_operation_reference(self, project_id: str, event_id: str) -> bool:
        return bool(self.session.scalar(select(select(OperationEventRef.event_id).where(
            OperationEventRef.project_id == project_id, OperationEventRef.event_id == event_id).exists())))

    def pending_cleanup_libraries(self, event_id: str) -> set[str]:
        return set(self.session.scalars(select(EventVectorCleanupTask.project_id).where(
            EventVectorCleanupTask.event_id == event_id)))

    def move_sealed_archive(self, row: EngineeringEvent, destination: str, updated_at: datetime) -> None:
        """Move the composite keys together. SQLite validates the new references at commit."""
        source, event_id = row.project_id, row.id
        self.session.execute(text("PRAGMA defer_foreign_keys=ON"))
        self.queue_event_vector_cleanup(source, event_id)
        self.session.execute(delete(EventVectorJob).where(EventVectorJob.project_id == source, EventVectorJob.event_id == event_id))
        # A receipt's optional seal reference can only name an event within the receipt's library.
        receipt = TurnReceipt
        self.session.execute(update(receipt).where(receipt.project_id == source,
            or_(receipt.sealed_event_id == event_id, receipt.event_id == event_id)).values(sealed_event_id=None))
        for table in (EventRecord, TurnSearch, TurnReceipt, EventUsage):
            self.session.execute(update(table).where(table.project_id == source, table.event_id == event_id)
                                 .values(project_id=destination))
        row.project_id = destination
        row.updated_at = updated_at
        self.session.flush()

    def stream(self, project_id: str, session_id: str) -> EventStream | None:
        return self.session.get(EventStream, (project_id, session_id), populate_existing=True)

    def receipt(self, project_id: str, session_id: str, end_seq: int) -> TurnReceipt | None:
        return self.session.get(TurnReceipt, (project_id, session_id, end_seq), populate_existing=True)

    def latest_archive_stream(self, project_ids: tuple[str, ...], session_id: str) -> EventStream | None:
        return self.session.scalar(select(EventStream).where(EventStream.project_id.in_(project_ids),
            EventStream.session_id == session_id).order_by(EventStream.last_end_seq.desc()).limit(1)
            .execution_options(populate_existing=True))

    def has_foreign_turn_receipt(self, project_id: str, session_id: str, start_seq: int, end_seq: int) -> bool:
        """Include body-free deletion tombstones when protecting a bound source range."""
        if self.session.scalar(select(DeletedSourceRange.session_id).where(
            DeletedSourceRange.session_id == session_id, DeletedSourceRange.start_seq <= end_seq,
            DeletedSourceRange.end_seq >= start_seq).limit(1)):
            return True
        return self.session.scalar(select(TurnReceipt.project_id).where(
            TurnReceipt.project_id != project_id, TurnReceipt.session_id == session_id,
            TurnReceipt.start_seq <= end_seq, TurnReceipt.end_seq >= start_seq,
        ).limit(1)) is not None

    def detach_event(self, project_id: str, event_id: str, *, deleted: bool = False) -> None:
        self.session.execute(update(EventStream).where(
            EventStream.project_id == project_id, EventStream.current_event_id == event_id,
        ).values(current_event_id=None))
        if deleted:
            self.session.execute(update(TurnReceipt).where(
                TurnReceipt.project_id == project_id, TurnReceipt.event_id == event_id,
            ).values(event_id=None, status="deleted"))
            self.session.execute(update(TurnReceipt).where(
                TurnReceipt.project_id == project_id, TurnReceipt.sealed_event_id == event_id,
            ).values(sealed_event_id=None))
