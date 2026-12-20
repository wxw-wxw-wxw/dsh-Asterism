from datetime import date, datetime

from sqlalchemy import CheckConstraint, Date, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


class PersonalMemory(Base):
    """Explicit membership in Me, with an optional reference to an archived record."""

    __tablename__ = "personal_memories"

    memory_id: Mapped[int] = mapped_column(Integer, ForeignKey("memories.id", ondelete="CASCADE"), primary_key=True)
    source_record_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("event_records.id", ondelete="SET NULL"), index=True,
    )


class MeRetention(Base):
    """Presence is a user-owned placement preference for one Me item."""

    __tablename__ = "me_retention"

    memory_id: Mapped[int] = mapped_column(ForeignKey("personal_memories.memory_id", ondelete="CASCADE"), primary_key=True)


class MeReadDay(Base):
    """One body-free activity record per Me item and UTC calendar day."""

    __tablename__ = "me_read_days"

    memory_id: Mapped[int] = mapped_column(ForeignKey("personal_memories.memory_id", ondelete="CASCADE"), primary_key=True)
    day: Mapped[date] = mapped_column(Date, primary_key=True)
    last_used_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class SessionMeAccess(Base):
    """A row exists only when the user has granted this bound session access."""

    __tablename__ = "session_me_access"

    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("session_library_bindings.session_id", ondelete="CASCADE"), primary_key=True,
    )


class MeSuggestion(Base):
    """One proposal per user message. Resolved rows retain only a body-free receipt."""

    __tablename__ = "me_suggestions"
    __table_args__ = (
        UniqueConstraint("session_id", "message_id"),
        CheckConstraint("(state = 'pending' AND type IS NOT NULL AND title IS NOT NULL AND content IS NOT NULL) OR "
                        "(state IN ('accepted', 'dismissed') AND type IS NULL AND title IS NULL AND content IS NULL)"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(44), ForeignKey("session_library_bindings.session_id", ondelete="CASCADE"))
    message_id: Mapped[str] = mapped_column(String(128))
    event_seq: Mapped[int | None] = mapped_column(Integer)
    accepted_memory_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("personal_memories.memory_id", ondelete="SET NULL"), unique=True,
    )
    state: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    type: Mapped[str | None] = mapped_column(String(32))
    title: Mapped[str | None] = mapped_column(String(120))
    content: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
