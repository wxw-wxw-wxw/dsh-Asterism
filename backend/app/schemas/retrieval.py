import unicodedata
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, ConfigDict, Field, StringConstraints, field_validator, model_validator

from app.schemas.engineering import Label, RequestModel, UTCTime


def normalized(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold()


Term = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=96)]
SearchChannel = Literal["all", "keywords", "aliases", "text"]


class RetrievalTerms(RequestModel):
    keywords: list[Term] = Field(default_factory=list, max_length=12)
    aliases: list[Term] = Field(default_factory=list, max_length=12)

    @field_validator("keywords", "aliases")
    @classmethod
    def unique_terms(cls, terms: list[str]) -> list[str]:
        seen = set()
        result = []
        for term in terms:
            key = normalized(term)
            if key not in seen:
                seen.add(key)
                result.append(term)
        return result


class TurnSearchResponse(RetrievalTerms):
    model_config = ConfigDict(extra="forbid", from_attributes=True)

    project_id: str
    event_id: str
    session_id: str
    start_seq: int
    end_seq: int
    occurred_start_at: UTCTime
    occurred_end_at: UTCTime
    updated_at: UTCTime


class SourceCursor(RequestModel):
    record_offset: int = Field(default=0, ge=0, le=9_999_999)
    text_offset: int = Field(default=0, ge=0, le=1_000_000_000)


class TurnLookupResponse(TurnSearchResponse):
    source_anchor: SourceCursor | None = None


class SourceExcerpt(RequestModel):
    record_id: str
    session_id: str
    event_seq: int
    event_type: Literal["user/message", "assistant/message", "tool/call", "tool/result"]
    occurred_at: UTCTime
    text: str
    text_offset: int
    total_chars: int


class EventSourcePage(RequestModel):
    project_id: str
    event_id: str
    records: list[SourceExcerpt]
    next: SourceCursor | None


class SearchQuery(RequestModel):
    q: Label = Field(max_length=200)
    channel: SearchChannel = "all"
    status: Literal["active", "released", "all"] = "active"
    phase: Literal["sealed", "open", "all"] = "sealed"
    event_id: UUID | None = None
    event_type: Label | None = Field(default=None, max_length=64)
    after: AwareDatetime | None = None
    before: AwareDatetime | None = None
    limit: int = Field(default=5, ge=1, le=20)
    offset: int = Field(default=0, ge=0)

    @model_validator(mode="after")
    def ordered_time_range(self):
        if self.after and self.before and self.after > self.before:
            raise ValueError("after must not be later than before")
        return self


class TimelineQuery(RequestModel):
    q: Label | None = Field(default=None, max_length=200)
    channel: SearchChannel = "all"
    status: Literal["active", "released", "all"] = "all"
    order: Literal["newest", "oldest"] = "newest"
    from_time: AwareDatetime | None = None
    until_time: AwareDatetime | None = None
    event_type: Label | None = Field(default=None, max_length=64)
    retained: Literal["true", "false"] | None = None
    activity: Literal["true"] | None = None
    limit: int = Field(default=20, ge=1, le=200)
    offset: int = Field(default=0, ge=0, le=9_999_999)

    @model_validator(mode="after")
    def ordered_time_range(self):
        if self.from_time and self.until_time and self.from_time >= self.until_time:
            raise ValueError("from_time must be earlier than until_time")
        return self


class TurnMatch(RequestModel):
    session_id: str
    start_seq: int
    end_seq: int
    occurred_start_at: UTCTime
    occurred_end_at: UTCTime
    matched_fields: list[str]
    matched_terms: list[str]
    excerpt: str
    metadata_path: str
    records_path: str


class EventSearchHit(RequestModel):
    event_id: str
    title: str
    event_type: str
    status: Literal["active", "released"]
    phase: Literal["open", "sealed"]
    occurred_start_at: UTCTime | None
    occurred_end_at: UTCTime | None
    summary_preview: str
    score: int
    matched_fields: list[str]
    matched_turn_count: int
    matches: list[TurnMatch]
    version_validity: Literal["unchecked"] = "unchecked"


class EventSearchResponse(RequestModel):
    project_id: str
    query: str
    total: int
    limit: int
    offset: int
    events: list[EventSearchHit]


class RerankedSearchQuery(RequestModel):
    q: Label = Field(max_length=200)
    limit: int = Field(default=3, ge=1, le=3)


class RerankedEventSearchHit(EventSearchHit):
    rerank_score: float = Field(ge=0, le=1)


class RerankedSearchResponse(EventSearchResponse):
    events: list[RerankedEventSearchHit]
