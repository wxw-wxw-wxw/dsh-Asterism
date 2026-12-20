import json
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal

from pydantic import (
    AfterValidator, BaseModel, ConfigDict, Field, JsonValue,
    StringConstraints, field_validator, model_validator,
)

from app.models.event_vector_job import VectorFailureStage


Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


def as_utc(value: datetime) -> datetime:
    """SQLite stores UTC datetimes without their timezone annotation."""
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


UTCTime = Annotated[datetime, AfterValidator(as_utc)]


class RequestModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class MetadataPatch(RequestModel):
    @model_validator(mode="before")
    @classmethod
    def reject_null_changes(cls, value: object) -> object:
        if isinstance(value, dict) and any(item is None for item in value.values()):
            raise ValueError("Metadata changes cannot be null.")
        return value


class ProjectCreate(RequestModel):
    name: Label = Field(max_length=255)
    root_path: Label
    capture_enabled: bool = False


class ProjectUpdate(MetadataPatch):
    name: Label | None = Field(default=None, max_length=255)
    capture_enabled: bool | None = None


class ProjectResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    root_path: str
    capture_enabled: bool
    created_at: UTCTime
    updated_at: UTCTime


class EventCreate(RequestModel):
    title: Label = Field(max_length=255)
    event_type: Label = Field(default="other", max_length=64)


class EventUpdate(MetadataPatch):
    event_type: Label | None = Field(default=None, max_length=64)
    tags: list[Label] | None = None
    retained: bool | None = None


class WorkingSummaryUpdate(RequestModel):
    text: Label


class EventSummary(RequestModel):
    """The first structured summary contract; it does not certify factual truth."""

    goal: Label
    facts: list[Label] = Field(default_factory=list)
    decisions: list[Label] = Field(default_factory=list)
    suggestions: list[Label] = Field(default_factory=list)
    hypotheses: list[Label] = Field(default_factory=list)
    outcome: Literal["completed", "incomplete", "unverified"]
    outcome_detail: str = ""
    next_steps: list[Label] = Field(default_factory=list)


class EventSeal(RequestModel):
    summary: EventSummary
    expected_record_count: int = Field(ge=1, strict=True)


class EventResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    title: str
    event_type: str
    phase: Literal["open", "sealed"]
    status: Literal["active", "released"]
    tags: list[str]
    retained: bool
    working_summary: str | None
    summary: EventSummary | None
    occurred_start_at: UTCTime | None
    occurred_end_at: UTCTime | None
    created_at: UTCTime
    updated_at: UTCTime
    sealed_at: UTCTime | None
    released_at: UTCTime | None


class EventVectorIndexStatus(BaseModel):
    project_id: str
    event_id: str
    state: Literal["not_registered", "pending", "failed", "ready"]
    failure_stage: VectorFailureStage | None = None


class TimelineEvent(BaseModel):
    """A timeline row exposes metadata without embedding archived content."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    title: str
    event_type: str
    phase: Literal["open", "sealed"]
    status: Literal["active", "released"]
    retained: bool
    occurred_start_at: UTCTime | None
    occurred_end_at: UTCTime | None
    created_at: UTCTime


class TimelineActivity(BaseModel):
    last_used_at: UTCTime
    active_days_30d: int


class TimelineResponse(BaseModel):
    project_id: str
    project_name: str
    events: list[TimelineEvent]
    next_offset: int | None
    activity: dict[str, TimelineActivity] = Field(default_factory=dict)


def json_identity(value: object) -> str:
    """Compare lossless JSON without confusing true with 1 or depending on key order."""
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def render_event_vector_input(title: str, summary: dict[str, JsonValue]) -> str:
    """Canonical input shared by the title-summary-v1 fingerprint and future encoder."""
    return json_identity({"title": title, "summary": summary})


class RecordBatch(RequestModel):
    source_header: dict[str, JsonValue]
    events: list[dict[str, JsonValue]] = Field(min_length=1)

    @field_validator("source_header")
    @classmethod
    def validate_header(cls, header: dict) -> dict:
        if not isinstance(header.get("id"), str) or not header["id"]:
            raise ValueError("Source header requires its original session id.")
        if not isinstance(header.get("cwd"), str) or not header["cwd"]:
            raise ValueError("Source header requires its original cwd.")
        if type(header.get("version")) is not int or header["version"] < 1:
            raise ValueError("Source header requires its format version.")
        json_identity(header)
        return header

    @field_validator("events")
    @classmethod
    def validate_events(cls, events: list[dict]) -> list[dict]:
        for event in events:
            if not isinstance(event.get("type"), str) or not event["type"] or "data" not in event:
                raise ValueError("Each source event requires type and data.")
            if type(event.get("seq")) is not int or not 0 <= event["seq"] <= 9007199254740991:
                raise ValueError("Source event seq must be a non-negative safe integer.")
            stamp = event.get("time")
            if type(stamp) is not int or not 0 <= stamp <= 253402300799999:
                raise ValueError("Source event time must be a supported Unix millisecond timestamp.")
            json_identity(event)
        return events


def source_time(event: dict) -> datetime:
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=event["time"])


class RecordResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    event_id: str
    dsh_session_id: str
    event_seq: int
    event_type: str
    message_id: str | None
    role: str | None
    source_kind: str | None
    source_header: dict[str, JsonValue]
    raw_event: dict[str, JsonValue]
    occurred_at: UTCTime
    created_at: UTCTime


class RecordReceipt(BaseModel):
    created_count: int
    existing_count: int
    record_count: int
    record_ids: list[str]
