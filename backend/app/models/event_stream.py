from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, ForeignKeyConstraint, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


class EventStream(Base):
    """One persistent current episode per project/session, independent of process lifetime."""

    __tablename__ = "event_streams"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "current_event_id"],
                             ["engineering_events.project_id", "engineering_events.id"], ondelete="RESTRICT"),
        CheckConstraint("last_end_seq >= -1", name="ck_stream_last_seq"),
    )

    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="RESTRICT"), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    current_event_id: Mapped[str | None] = mapped_column(String(36))
    last_end_seq: Mapped[int] = mapped_column(Integer, default=-1, nullable=False)


class DeletedSourceRange(Base):
    """Body-free replay guard that survives removal of the owning library."""

    __tablename__ = "deleted_source_ranges"

    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    start_seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    end_seq: Mapped[int] = mapped_column(Integer, primary_key=True)


class TurnReceipt(Base):
    """A body-free deduplication receipt; deletion leaves a tombstone, never a replay instruction."""

    __tablename__ = "turn_receipts"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "event_id"],
                             ["engineering_events.project_id", "engineering_events.id"], ondelete="RESTRICT"),
        ForeignKeyConstraint(["project_id", "sealed_event_id"],
                             ["engineering_events.project_id", "engineering_events.id"], ondelete="RESTRICT"),
        UniqueConstraint("project_id", "session_id", "start_seq", name="uq_receipt_turn_start"),
        CheckConstraint("status IN ('accepted', 'deleted')", name="ck_receipt_status"),
    )

    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="RESTRICT"), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    end_seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    start_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    event_id: Mapped[str | None] = mapped_column(String(36))
    sealed_event_id: Mapped[str | None] = mapped_column(String(36))
    status: Mapped[str] = mapped_column(String(16), default="accepted", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
