from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, StrictStr, model_validator

from app.schemas.engineering import (
    EventResponse, ProjectResponse, RecordBatch, RecordResponse, RequestModel, UTCTime, json_identity,
)
from app.schemas.turns import ReceiptResponse, StreamResponse

Sha256 = Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{64}$")]


class Scope(RequestModel):
    project_id: str
    session_id: StrictStr = Field(min_length=1, max_length=255)
    root_path: StrictStr
    current_cwd: StrictStr


class NativeSnapshot(RequestModel):
    session: dict[str, JsonValue]
    events: list[dict[str, JsonValue]] = Field(min_length=1, max_length=4096)
    inheritedEventCount: Annotated[int, Field(strict=True, ge=0, le=0)]

    @model_validator(mode="after")
    def native_shape(self):
        RecordBatch.validate_header(self.session)
        RecordBatch.validate_events(self.events)
        if not 1 <= len(self.events) <= 4096 or any(raw["seq"] != index for index, raw in enumerate(self.events)):
            raise ValueError("A complete bounded native log is required.")
        return self


class Observation(RequestModel):
    through_seq: Annotated[int, Field(strict=True, ge=0)]
    surface_nodes: list[Annotated[int, Field(strict=True, ge=0)]] = Field(max_length=4096)
    content_generation: Annotated[int, Field(strict=True, ge=0)]
    activity: Literal["idle"]


class RequiredItem(RequestModel):
    id: StrictStr = Field(min_length=1, max_length=128)
    kind: Literal["project_constraint", "current_task", "current_work"]
    seq: Annotated[int, Field(strict=True, ge=0)]
    text: StrictStr = Field(min_length=1, max_length=8192)


# Forbid ignored extensions: no untracked copied body may hide in response-shaped metadata.
class ProjectCopy(ProjectResponse):
    model_config = ConfigDict(extra="forbid")


class EventCopy(EventResponse):
    model_config = ConfigDict(extra="forbid")


class RecordCopy(RecordResponse):
    model_config = ConfigDict(extra="forbid")


class StreamCopy(StreamResponse):
    current_event: EventCopy | None


class Archive(RequestModel):
    project: ProjectCopy
    stream: StreamCopy
    events: list[EventCopy] = Field(min_length=1, max_length=64)
    records: list[RecordCopy] = Field(min_length=1, max_length=4096)
    receipts: list[ReceiptResponse] = Field(min_length=1, max_length=64)


class Trigger(RequestModel):
    kind: Literal["event_sealed"]
    project_id: str
    session_id: str
    event_id: str


class CheckpointReceipt(RequestModel):
    version: Annotated[int, Field(strict=True, ge=1, le=1)]
    operation_id: UUID
    checkpoint_seq: Annotated[int, Field(strict=True, ge=1, le=4096)]
    evidence_sha256: Sha256
    base_input_sha256: Sha256
    candidate_sha256: Sha256
    checkpoint_event_sha256: Sha256


class PlanningInput(RequestModel):
    schema_version: Literal[1]
    selection_mode: Literal["whole_event", "preserve_injections"]
    checkpoint_mode: Literal["operation-v1"] | None = None
    scope: Scope
    snapshot: NativeSnapshot
    observation: Observation
    archive: Archive
    trigger: Trigger
    required: list[RequiredItem] = Field(min_length=2, max_length=64)
    estimated_token_limit: Annotated[int, Field(strict=True, ge=1)]
    checkpoint_receipts: list[CheckpointReceipt] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def checkpoint_contract(self):
        if self.checkpoint_receipts and self.checkpoint_mode != "operation-v1":
            raise ValueError("Only committed production checkpoints can be used.")
        return self


class OperationCreate(RequestModel):
    operation_id: UUID
    candidate_event_id: UUID
    planning_input: dict[str, JsonValue]
    parent_operation_ids: list[UUID] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def bounded_input(self):
        # Preserve the original JSON values; parsed response dates must not rewrite the frozen copy.
        if type(self.planning_input.get("schema_version")) is not int:
            raise ValueError("Planning schema version must be an integer.")
        if len(json_identity(self.planning_input).encode("utf-8")) > 1048576:
            raise ValueError("Planning input exceeds 1 MiB.")
        PlanningInput.model_validate(self.planning_input)
        if len(set(self.parent_operation_ids)) != len(self.parent_operation_ids) or self.operation_id in self.parent_operation_ids:
            raise ValueError("Parents must be distinct earlier operations.")
        return self


class OperationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    project_id: str
    session_id: str
    candidate_event_id: str
    stage: Literal["evidence_only"]
    evidence_state: Literal["available", "purged"]
    evidence_sha256: str
    created_at: UTCTime
    purged_at: UTCTime | None
    purged_by_event_id: str | None


class RequestPauseResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    project_id: str
    session_id: str
    operation_id: str
    reason_code: Literal["replacement_unresolved"]
    created_at: UTCTime


class SessionRequestGateResponse(BaseModel):
    project_id: str
    session_id: str
    pause: RequestPauseResponse | None


class ApplicationIntentCreate(RequestModel):
    evidence_sha256: Sha256
    expected_seq: Annotated[int, Field(strict=True, ge=1, le=4096)]
    expected_payload_sha256: Sha256
    payload_hash_format: Literal["dsh-event-payload-v1"]


class ApplicationIntentResponse(ApplicationIntentCreate):
    model_config = ConfigDict(from_attributes=True)

    project_id: str
    session_id: str
    operation_id: str
    state: Literal["applying"] = "applying"
    payload_hash_format: Literal["dsh-event-payload-v1"] = "dsh-event-payload-v1"
    created_at: UTCTime


class OperationCommitCreate(RequestModel):
    evidence_sha256: Sha256
    observed_seq: Annotated[int, Field(strict=True, ge=1, le=4096)]
    observed_payload_sha256: Sha256
    observed_event_sha256: Sha256


class OperationCommitResponse(OperationCommitCreate):
    model_config = ConfigDict(from_attributes=True)

    project_id: str
    session_id: str
    operation_id: str
    state: Literal["committed"] = "committed"
    created_at: UTCTime


class OperationAbortCreate(RequestModel):
    evidence_sha256: Sha256
    proof: Literal["append_not_invoked", "no_application_intent"]


class OperationAbortResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    project_id: str
    session_id: str
    operation_id: str
    evidence_sha256: Sha256
    state: Literal["aborted"]
    created_at: UTCTime
