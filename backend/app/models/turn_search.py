from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKeyConstraint, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


class TurnSearch(Base):
    """Deletable search material for one completed turn; receipts stay body-free."""

    __tablename__ = "turn_search"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "event_id"],
                             ["engineering_events.project_id", "engineering_events.id"], ondelete="CASCADE"),
        ForeignKeyConstraint(["project_id", "session_id", "end_seq"],
                             ["turn_receipts.project_id", "turn_receipts.session_id", "turn_receipts.end_seq"], ondelete="CASCADE"),
    )

    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    end_seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    event_id: Mapped[str] = mapped_column(String(36), nullable=False, index=True)
    start_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    keywords: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    aliases: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    search_text: Mapped[str] = mapped_column(Text, nullable=False)
    occurred_start_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    occurred_end_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
