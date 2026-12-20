from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKeyConstraint, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


class EventUsage(Base):
    """An observation identity and timing only, independent of archived content."""

    __tablename__ = "event_usage"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "event_id"], ["engineering_events.project_id", "engineering_events.id"],
                             ondelete="CASCADE"),
        CheckConstraint("kind IN ('search_hit', 'summary_read', 'source_read', 'checkpoint_reference', 'user_view')"),
        Index("ix_event_usage_scope_time", "project_id", "event_id", "observed_at"),
    )

    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    event_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    observation_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    kind: Mapped[str] = mapped_column(String(24), nullable=False)
    session_id: Mapped[str | None] = mapped_column(String(255))
    observed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
