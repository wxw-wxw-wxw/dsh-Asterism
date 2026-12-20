from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from sqlalchemy.orm import Session

from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace, VectorInputIdentity
from app.services.engineering import EngineeringConflictError, checked_vector_input
from app.services.vector_store import VectorStorePairingError, require_vector_store


@dataclass(frozen=True)
class VectorAddress:
    project_id: UUID
    event_id: UUID
    space: EmbeddingSpace

    def cleanup_key(self) -> tuple[str, str, str, int]:
        return str(self.project_id), str(self.event_id), self.space.model_key, self.space.dimensions


@dataclass(frozen=True)
class VectorDifference:
    kind: Literal["orphan", "missing", "mismatch", "untracked"]
    target: VectorAddress


@dataclass(frozen=True)
class VectorReadFailure:
    stage: Literal["pairing", "sqlite_inventory", "chroma_open", "chroma_inventory", "target_read"]
    code: str
    collection: str | None = None
    target: VectorAddress | None = None


@dataclass(frozen=True)
class VectorReconciliationReport:
    differences: tuple[VectorDifference, ...] = ()
    failures: tuple[VectorReadFailure, ...] = ()


@dataclass(frozen=True)
class VectorRepairResult:
    target: VectorAddress
    status: Literal["queued", "already_queued", "source_exists", "vector_missing", "source_unavailable",
                    "job_not_ready", "vector_matches", "collection_review", "failed"]
    code: str | None = None


def reconcile_vector_index(sessions: Callable[[], Session], index: ChromaEventIndex) -> VectorReconciliationReport:
    """Compare both inventories and verify each candidate without modifying either store."""
    with sessions() as session:
        try:
            require_vector_store(session, index)
        except Exception as error:
            code = str(error) if isinstance(error, VectorStorePairingError) else type(error).__name__
            return VectorReconciliationReport(failures=(VectorReadFailure("pairing", code),))
        try:
            targets = {VectorAddress(UUID(project), UUID(event), EmbeddingSpace(model, dimensions))
                       for project, event, model, dimensions in EngineeringRepository(session).ready_vector_addresses()}
        except Exception as error:
            return VectorReconciliationReport(failures=(VectorReadFailure("sqlite_inventory", type(error).__name__),))

    try:
        collections = index.event_collections()
    except Exception as error:
        return VectorReconciliationReport(failures=(VectorReadFailure("chroma_inventory", type(error).__name__),))

    failures = []
    unreadable = set()
    for name, scope in collections:
        if scope is None:
            failures.append(VectorReadFailure("chroma_inventory", "invalid_collection", collection=name))
            continue
        project, space = scope
        try:
            targets.update(VectorAddress(project, event, space) for event in index.event_ids(project, space))
        except Exception as error:
            unreadable.add(scope)
            failures.append(VectorReadFailure("chroma_inventory", type(error).__name__, collection=name))

    differences = []
    for target in sorted(targets, key=lambda item: (item.project_id, item.space.model_key, item.space.dimensions, item.event_id)):
        if (target.project_id, target.space) in unreadable:
            continue
        try:
            with sessions() as session:
                repository = EngineeringRepository(session)
                # Recheck under the same reservation as index writes and cleanup, one target at a time.
                with repository.write():
                    require_vector_store(session, index)
                    difference = _inspect_target(repository, index, target)
        except VectorStorePairingError as error:
            failures.append(VectorReadFailure("pairing", str(error)))
            return VectorReconciliationReport(failures=tuple(failures))
        except Exception as error:
            failures.append(VectorReadFailure("target_read", type(error).__name__, target=target))
        else:
            if difference is not None:
                differences.append(difference)
    return VectorReconciliationReport(tuple(differences), tuple(failures))


def _inspect_target(repository: EngineeringRepository, index: ChromaEventIndex,
                    target: VectorAddress) -> VectorDifference | None:
    project, event = str(target.project_id), str(target.event_id)
    space = target.space
    job = repository.latest_vector_job(project, event, space.model_key, space.dimensions)
    if job is not None:
        if job.state == "ready":
            source = VectorInputIdentity(job.input_format, job.input_sha256)
            status = index.input_status(target.project_id, space, target.event_id, source)
            if status != "match":
                return VectorDifference(status, target)
        return None

    if repository.session.get(EventVectorCleanupTask, target.cleanup_key()) is not None:
        return None
    if not index.contains(target.project_id, space, target.event_id):
        return None
    kind = "untracked" if repository.get_event(project, event) is not None else "orphan"
    return VectorDifference(kind, target)


def enqueue_orphan_cleanup(sessions: Callable[[], Session], index: ChromaEventIndex,
                           report: VectorReconciliationReport) -> tuple[VectorRepairResult, ...]:
    """Use reported orphans as hints, with an independent transaction per target."""
    targets = (difference.target for difference in report.differences if difference.kind == "orphan")
    return _apply_repairs(sessions, index, targets, _enqueue_orphan)


def requeue_index_repairs(sessions: Callable[[], Session], index: ChromaEventIndex,
                          report: VectorReconciliationReport, *,
                          allow_missing_collection: bool = False) -> tuple[VectorRepairResult, ...]:
    """Requeue an existing ready job only while its sealed source and confirmed difference still match."""
    targets = (difference.target for difference in report.differences if difference.kind in ("missing", "mismatch"))

    def recheck(repository: EngineeringRepository, index: ChromaEventIndex, target: VectorAddress) -> VectorRepairResult:
        return _requeue_index_repair(repository, index, target, allow_missing_collection=allow_missing_collection)

    return _apply_repairs(sessions, index, targets, recheck)


def _apply_repairs(sessions: Callable[[], Session], index: ChromaEventIndex, targets: Iterable[VectorAddress],
                   apply: Callable[[EngineeringRepository, ChromaEventIndex, VectorAddress], VectorRepairResult],
                   ) -> tuple[VectorRepairResult, ...]:
    results = []
    for target in dict.fromkeys(targets):
        try:
            with sessions() as session:
                repository = EngineeringRepository(session)
                with repository.write():
                    require_vector_store(session, index)
                    result = apply(repository, index, target)
        except VectorStorePairingError as error:
            results.append(VectorRepairResult(target, "failed", str(error)))
            break
        except Exception as error:
            results.append(VectorRepairResult(target, "failed", type(error).__name__))
        else:
            results.append(result)
    return tuple(results)


def _enqueue_orphan(repository: EngineeringRepository, index: ChromaEventIndex,
                    target: VectorAddress) -> VectorRepairResult:
    key = target.cleanup_key()
    project, event, model, dimensions = key
    if (repository.get_event(project, event) is not None
            or repository.latest_vector_job(project, event, model, dimensions) is not None):
        return VectorRepairResult(target, "source_exists")
    if repository.session.get(EventVectorCleanupTask, key) is not None:
        return VectorRepairResult(target, "already_queued")
    if not index.contains(target.project_id, target.space, target.event_id):
        return VectorRepairResult(target, "vector_missing")
    repository.session.add(EventVectorCleanupTask(project_id=project, event_id=event, model_key=model, dimensions=dimensions))
    return VectorRepairResult(target, "queued")


def _requeue_index_repair(repository: EngineeringRepository, index: ChromaEventIndex, target: VectorAddress, *,
                          allow_missing_collection: bool) -> VectorRepairResult:
    key = target.cleanup_key()
    project, event_id, model, dimensions = key
    event = repository.get_event(project, event_id)
    if event is None or repository.session.get(EventVectorCleanupTask, key) is not None:
        return VectorRepairResult(target, "source_unavailable")
    job = repository.latest_vector_job(project, event_id, model, dimensions)
    if job is None or job.state != "ready" or repository.get_vector_job_claim(job.id) is not None:
        return VectorRepairResult(target, "job_not_ready")
    try:
        checked_vector_input(event, job)
    except EngineeringConflictError:
        return VectorRepairResult(target, "source_unavailable")
    if not allow_missing_collection and not index.has_event_collection(target.project_id, target.space):
        return VectorRepairResult(target, "collection_review")
    source = VectorInputIdentity(job.input_format, job.input_sha256)
    status = index.input_status(target.project_id, target.space, target.event_id, source)
    if status == "match":
        return VectorRepairResult(target, "vector_matches")
    now = utc_now()
    job.state = "pending"
    job.last_error_stage = "chroma_verify"
    job.last_error_code = f"index_{status}"
    job.last_failed_at = job.updated_at = now
    return VectorRepairResult(target, "queued", job.last_error_code)


def retry_failed_index_job(sessions: Callable[[], Session], index: ChromaEventIndex, job_id: UUID
                           ) -> Literal["queued", "job_unavailable", "source_unavailable"]:
    """Requeue one explicitly selected failed job and keep its last failure for inspection."""
    with sessions() as session:
        repository = EngineeringRepository(session)
        with repository.write():
            require_vector_store(session, index)
            job = session.get(EventVectorJob, str(job_id))
            if job is None or job.state != "failed" or job.model_key is None or job.dimensions is None:
                return "job_unavailable"
            latest = repository.latest_vector_job(job.project_id, job.event_id, job.model_key, job.dimensions)
            if latest is None or latest.id != job.id or repository.get_vector_job_claim(job.id) is not None:
                return "job_unavailable"
            event = repository.get_event(job.project_id, job.event_id)
            key = (job.project_id, job.event_id, job.model_key, job.dimensions)
            if event is None or session.get(EventVectorCleanupTask, key) is not None:
                return "source_unavailable"
            try:
                checked_vector_input(event, job)
            except EngineeringConflictError:
                return "source_unavailable"
            job.state = "pending"
            job.updated_at = utc_now()
    return "queued"
