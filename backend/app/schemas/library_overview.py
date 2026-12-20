from pydantic import BaseModel


class OverviewSession(BaseModel):
    session_id: str
    bound: bool
    has_records: bool


class LibraryOverview(BaseModel):
    """Body-free aggregate counts for one event library."""

    library_id: str
    event_count: int
    open_count: int
    sealed_count: int
    released_count: int
    turn_count: int
    record_count: int
    estimated_content_bytes: int
    session_count: int
    sessions: list[OverviewSession]
    next_offset: int | None
