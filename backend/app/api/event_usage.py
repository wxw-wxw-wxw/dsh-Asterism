from typing import Annotated, Literal

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.engineering import ServiceDependency
from app.models.context_operation import ContextOperation, OperationResolution
from app.models.event_usage import EventUsage
from app.models.memory import utc_now
from app.schemas.engineering import RequestModel, UTCTime


router = APIRouter(prefix="/projects/{project_id}", tags=["engineering-usage"])
UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
UUIDText = Annotated[str, StringConstraints(pattern=UUID_PATTERN)]
SessionId = Annotated[str, StringConstraints(min_length=1, max_length=255, pattern=r"^[a-zA-Z0-9_-]+$")]
ToolKind = Literal["search_hit", "summary_read", "source_read"]
UsageKind = Literal["search_hit", "summary_read", "source_read", "checkpoint_reference", "user_view"]


class ToolObservation(RequestModel):
    kind: ToolKind
    event_id: UUIDText
    observation_id: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    session_id: SessionId
    submitted: bool = Field(strict=True)


class ReferenceObservation(RequestModel):
    kind: Literal["checkpoint_reference"]
    event_id: UUIDText
    observation_id: UUIDText  # Existing operation ID.
    session_id: SessionId


class ViewObservation(RequestModel):
    kind: Literal["user_view"]
    event_id: UUIDText
    observation_id: UUIDText


Observation = Annotated[ToolObservation | ReferenceObservation | ViewObservation, Field(discriminator="kind")]


class UsageBatch(RequestModel):
    observations: list[Observation] = Field(min_length=1, max_length=32)

    @model_validator(mode="after")
    def unique_observations(self):
        identities = {(item.event_id, item.observation_id) for item in self.observations}
        if len(identities) != len(self.observations):
            raise ValueError("Duplicate observation identity in a batch.")
        return self


class UsageEntry(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    kind: UsageKind
    session_id: str | None
    observed_at: UTCTime
    submitted_at: UTCTime | None


class UsagePage(BaseModel):
    project_id: str
    event_id: str
    counts: dict[UsageKind, int]
    submitted_counts: dict[UsageKind, int]
    recent: list[UsageEntry]


def committed_reference(db: Session, project_id: str, item: ReferenceObservation) -> bool:
    return db.scalar(select(OperationResolution.operation_id).join(
        ContextOperation, ContextOperation.id == OperationResolution.operation_id,
    ).where(OperationResolution.operation_id == item.observation_id, OperationResolution.project_id == project_id,
            OperationResolution.session_id == item.session_id, OperationResolution.state == "committed",
            ContextOperation.project_id == project_id, ContextOperation.session_id == item.session_id,
            ContextOperation.candidate_event_id == item.event_id)) is not None


@router.post("/event-usage", status_code=204)
def record_usage(project_id: str, payload: UsageBatch, service: ServiceDependency) -> Response:
    """A local adapter receipt. Submission can only advance an already observed tool result."""
    return write_usage(project_id, payload, service)


def write_usage(project_id: str, payload: UsageBatch, service: ServiceDependency, *, library_scope: bool = False) -> Response:
    repository = service.repository
    db = repository.session
    with repository.write():
        (service.library if library_scope else service.project)(project_id)
        for item in payload.observations:
            event = repository.get_event(project_id, item.event_id)
            if event is None:
                continue
            row = db.get(EventUsage, (project_id, item.event_id, item.observation_id), populate_existing=True)
            session_id = None if isinstance(item, ViewObservation) else item.session_id
            if isinstance(item, ToolObservation) and item.submitted:
                if row and row.kind == item.kind and row.session_id == session_id and row.submitted_at is None:
                    row.submitted_at = utc_now()
                continue
            if row is not None:
                continue
            if isinstance(item, ToolObservation) and (event.status != "active" or event.phase != "sealed"):
                continue
            reference = isinstance(item, ReferenceObservation)
            if reference and not committed_reference(db, project_id, item):
                continue
            now = utc_now()
            db.add(EventUsage(project_id=project_id, event_id=item.event_id, observation_id=item.observation_id,
                              kind=item.kind, session_id=session_id, observed_at=now,
                              submitted_at=now if reference else None))
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/events/{event_id}/usage", response_model=UsagePage)
def usage_page(project_id: str, event_id: str, service: ServiceDependency, response: Response) -> UsagePage:
    service.event(project_id, event_id)
    db = service.repository.session
    scope = (EventUsage.project_id == project_id, EventUsage.event_id == event_id)
    counts = db.execute(select(EventUsage.kind, func.count(), func.count(EventUsage.submitted_at))
                        .where(*scope).group_by(EventUsage.kind)).all()
    recent = db.scalars(select(EventUsage).where(*scope)
                        .order_by(EventUsage.observed_at.desc(), EventUsage.observation_id).limit(20))
    response.headers["Cache-Control"] = "no-store"
    return UsagePage(project_id=project_id, event_id=event_id, counts={kind: count for kind, count, _ in counts},
                     submitted_counts={kind: count for kind, _, count in counts if count},
                     recent=[UsageEntry.model_validate(row) for row in recent])
