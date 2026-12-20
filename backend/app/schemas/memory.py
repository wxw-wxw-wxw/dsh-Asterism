from datetime import datetime
from enum import Enum

from pydantic import BaseModel, ConfigDict, Field, field_validator


class MemoryType(str, Enum):
    ANCHOR = "anchor"
    PROJECT = "project"
    TASK = "task"
    PROFILE = "profile"
    PREFERENCE = "preference"
    EPISODIC = "episodic"


class MemoryStatus(str, Enum):
    DRAFT = "draft"
    ACTIVE = "active"
    RELEASED = "released"
    DELETED = "deleted"


class MemorySource(str, Enum):
    MANUAL = "manual"
    AI_SUGGESTED = "ai_suggested"
    IMPORTED = "imported"


class MemoryCreate(BaseModel):
    type: MemoryType
    title: str = Field(min_length=1, max_length=255)
    content: str = Field(min_length=1)
    scope_type: str = Field(default="global", min_length=1, max_length=32)
    scope_id: str | None = Field(default=None, max_length=255)
    status: MemoryStatus = MemoryStatus.ACTIVE
    priority: int = 0
    source: MemorySource = MemorySource.MANUAL

    @field_validator("status")
    @classmethod
    def validate_initial_status(cls, status: MemoryStatus) -> MemoryStatus:
        if status not in {MemoryStatus.DRAFT, MemoryStatus.ACTIVE}:
            raise ValueError("A new memory must be draft or active.")
        return status


class MemoryUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=255)
    content: str | None = Field(default=None, min_length=1)
    priority: int | None = None
    scope_type: str | None = Field(default=None, min_length=1, max_length=32)
    scope_id: str | None = Field(default=None, max_length=255)


class MemoryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    type: MemoryType
    title: str
    content: str
    scope_type: str
    scope_id: str | None
    status: MemoryStatus
    priority: int
    source: MemorySource
    version: int
    created_at: datetime
    updated_at: datetime
    released_at: datetime | None
