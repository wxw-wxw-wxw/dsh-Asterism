from typing import Literal
from uuid import UUID

from pydantic import Field, model_validator

from app.schemas.engineering import EventResponse, EventSummary, Label, RecordBatch, RequestModel, UTCTime
from app.schemas.retrieval import RetrievalTerms


class TurnAnalysis(RequestModel):
    action: Literal["start", "continue", "switch"]
    reason: Label
    title: Label = Field(max_length=255)
    event_type: Label = Field(max_length=64)
    summary: EventSummary
    retrieval: RetrievalTerms | None = None


class CompleteTurn(RecordBatch):
    analysis: TurnAnalysis

    @model_validator(mode="after")
    def complete_turn(self):
        first, last = self.events[0], self.events[-1]
        if first["type"] != "turn/start" or last["type"] != "turn/end":
            raise ValueError("A turn must include its original start and end.")
        if any(event["seq"] != first["seq"] + index for index, event in enumerate(self.events)):
            raise ValueError("Turn source positions must be contiguous.")
        if any(event["type"] in ("turn/start", "turn/end") for event in self.events[1:-1]):
            raise ValueError("Submit exactly one whole turn.")
        if not isinstance(first["data"], dict) or not isinstance(last["data"], dict):
            raise ValueError("Invalid turn boundary data.")
        turn = first["data"].get("turn")
        if type(turn) is not int or turn < 1 or type(last["data"].get("turn")) is not int or last["data"]["turn"] != turn:
            raise ValueError("Turn boundaries must have the same turn number.")
        return self


class TurnApply(CompleteTurn):
    project_revision: UTCTime
    expected_archive_library_id: str | None = None
    expected_previous_end_seq: int = Field(ge=-1, strict=True)
    expected_current_event_id: str | None
    expected_event_updated_at: UTCTime | None

    @model_validator(mode="after")
    def current_version(self):
        if (self.expected_current_event_id is None) != (self.expected_event_updated_at is None):
            raise ValueError("Current event identity and revision must be supplied together.")
        return self


class StreamResponse(RequestModel):
    project_id: str
    session_id: str
    last_end_seq: int
    current_event: EventResponse | None


class ArchivePlan(RequestModel):
    request_id: UUID | None


class ReceiptResponse(RequestModel):
    project_id: str
    session_id: str
    start_seq: int
    end_seq: int
    status: Literal["accepted", "deleted"]
    event_id: str | None
    sealed_event_id: str | None


class StreamClose(RequestModel):
    expected_current_event_id: Label
    expected_updated_at: UTCTime | None = None


class ArchiveProgress(RequestModel):
    """Desktop management metadata. Never include a working summary or a raw turn."""
    session_id: str | None = None
    bound_library_id: str | None = None
    last_end_seq: int = -1
    written_at: UTCTime | None = None
    event_id: str | None = None
    library_id: str | None = None
    library_name: str | None = None
    title: str | None = None
    updated_at: UTCTime | None = None
    phase: Literal["open", "sealed"] | None = None
    vector: Literal["pending", "failed", "ready", "not_registered"] | None = None
    can_close: bool = False
