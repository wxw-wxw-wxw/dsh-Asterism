from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    JSON, Boolean, CheckConstraint, DateTime, ForeignKey,
    ForeignKeyConstraint, Index, Integer, String, Text, UniqueConstraint, text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


def new_id() -> str:
    return str(uuid4())


class Project(Base):
    """Event library identity. A directory is required by legacy project adapters."""

    __tablename__ = "projects"
    __table_args__ = (
        CheckConstraint("library_kind IN ('project', 'chat', 'custom')", name="ck_projects_library_kind"),
        CheckConstraint("library_kind = 'project' OR root_path IS NULL", name="ck_projects_library_root"),
        Index("uq_projects_single_chat", "library_kind", unique=True, sqlite_where=text("library_kind = 'chat'")),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    root_path: Mapped[str | None] = mapped_column(Text, unique=True)
    library_kind: Mapped[str] = mapped_column(String(16), nullable=False, server_default="project")
    capture_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class SessionLibraryBinding(Base):
    """A DSH session's explicit library and admitted working directory."""

    __tablename__ = "session_library_bindings"

    session_id: Mapped[str] = mapped_column(String(44), primary_key=True)
    library_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="RESTRICT"), index=True)
    workspace_root: Mapped[str] = mapped_column(Text, nullable=False)
    created_library_name: Mapped[str | None] = mapped_column(String(255))


class PromptLibrarySelection(Base):
    """An explicit lookup scope for one native DSH request; stores no prompt text."""

    __tablename__ = "prompt_library_selections"

    session_id: Mapped[str] = mapped_column(ForeignKey("session_library_bindings.session_id"), primary_key=True)
    request_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    library_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PromptIntent(Base):
    """Body-free record of the admission decision for one claimed user input."""

    __tablename__ = "prompt_intents"
    __table_args__ = (CheckConstraint("intent IN ('chat', 'project', 'uncertain')", name="ck_prompt_intent"),)

    session_id: Mapped[str] = mapped_column(ForeignKey("session_library_bindings.session_id"), primary_key=True)
    request_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    intent: Mapped[str] = mapped_column(String(16), nullable=False)


class EngineeringEvent(Base):
    """A historical episode, separate from mutable MemoryItem knowledge."""

    __tablename__ = "engineering_events"
    __table_args__ = (
        UniqueConstraint("project_id", "id", name="uq_event_project_id"),
        CheckConstraint("phase IN ('open', 'sealed')", name="ck_event_phase"),
        CheckConstraint("status IN ('active', 'released')", name="ck_event_status"),
        CheckConstraint(
            "(phase = 'open' AND summary IS NULL AND sealed_at IS NULL) OR "
            "(phase = 'sealed' AND summary IS NOT NULL AND sealed_at IS NOT NULL AND working_summary IS NULL)",
            name="ck_event_seal_state",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="RESTRICT"), index=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    phase: Mapped[str] = mapped_column(String(16), default="open", nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="active", nullable=False)
    tags: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    retained: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    working_summary: Mapped[str | None] = mapped_column(Text)
    summary: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    occurred_start_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    occurred_end_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    sealed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    released_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class EventRecord(Base):
    """An independent, append-only source copy with its original DSH envelope."""

    __tablename__ = "event_records"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "event_id"],
            ["engineering_events.project_id", "engineering_events.id"],
            ondelete="CASCADE",
            name="fk_record_event_scope",
        ),
        UniqueConstraint("project_id", "dsh_session_id", "event_seq", name="uq_record_source"),
        CheckConstraint("event_seq >= 0", name="ck_record_seq"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(String(36), nullable=False, index=True)
    event_id: Mapped[str] = mapped_column(String(36), nullable=False, index=True)
    dsh_session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    event_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    event_type: Mapped[str] = mapped_column(String(255), nullable=False)
    message_id: Mapped[str | None] = mapped_column(String(255))
    role: Mapped[str | None] = mapped_column(String(32))
    source_kind: Mapped[str | None] = mapped_column(String(255))
    source_header: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    raw_event: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
