from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, ForeignKeyConstraint, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.memory import utc_now


class ContextOperation(Base):
    """Immutable evidence foundation, never an assertion that a native operation executed."""

    __tablename__ = "context_operations"
    __table_args__ = (
        UniqueConstraint("project_id", "id", name="uq_operation_project_id"),
        CheckConstraint("stage = 'evidence_only'", name="ck_operation_stage"),
        CheckConstraint("(evidence_state = 'available' AND evidence_body IS NOT NULL AND purged_at IS NULL) OR "
                        "(evidence_state = 'purged' AND evidence_body IS NULL AND purged_at IS NOT NULL)",
                        name="ck_operation_evidence"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="RESTRICT"), index=True)
    session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # Deliberately retained as a body-free identifier after the event is deleted.
    candidate_event_id: Mapped[str] = mapped_column(String(36), nullable=False)
    stage: Mapped[str] = mapped_column(String(32), default="evidence_only", nullable=False)
    evidence_state: Mapped[str] = mapped_column(String(16), default="available", nullable=False)
    evidence_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    evidence_body: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    purged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    purged_by_event_id: Mapped[str | None] = mapped_column(String(36))


class OperationEventRef(Base):
    """Server-verified direct event dependencies, including non-candidate source events."""

    __tablename__ = "operation_event_refs"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"], ondelete="CASCADE"),
        ForeignKeyConstraint(["project_id", "event_id"], ["engineering_events.project_id", "engineering_events.id"], ondelete="CASCADE"),
    )
    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    event_id: Mapped[str] = mapped_column(String(36), primary_key=True)


class OperationParentRef(Base):
    """Explicit same-project evidence dependencies; these are not native execution receipts."""

    __tablename__ = "operation_parent_refs"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"], ondelete="CASCADE"),
        ForeignKeyConstraint(["project_id", "parent_operation_id"], ["context_operations.project_id", "context_operations.id"], ondelete="RESTRICT"),
        CheckConstraint("operation_id != parent_operation_id", name="ck_operation_not_own_parent"),
    )
    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    parent_operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)


class SessionRequestPause(Base):
    """Unresolved pause obligation, independent of the operation's evidence body."""

    __tablename__ = "session_request_pauses"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"],
            ondelete="RESTRICT",
        ),
        UniqueConstraint("operation_id", name="uq_request_pause_operation"),
        CheckConstraint("reason_code = 'replacement_unresolved'", name="ck_request_pause_reason"),
    )

    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    operation_id: Mapped[str] = mapped_column(String(36), nullable=False)
    reason_code: Mapped[str] = mapped_column(String(32), default="replacement_unresolved", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)


class OperationApplicationIntent(Base):
    """Body-free, immutable expectation recorded before any native append."""

    __tablename__ = "operation_application_intents"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"],
            ondelete="RESTRICT",
        ),
        CheckConstraint("expected_seq BETWEEN 1 AND 4096", name="ck_application_intent_seq"),
    )

    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    project_id: Mapped[str] = mapped_column(String(36), nullable=False)
    session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    evidence_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    expected_seq: Mapped[int] = mapped_column(nullable=False)
    expected_payload_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)


class OperationResolution(Base):
    """Body-free terminal receipt that survives deletion of the frozen evidence."""

    __tablename__ = "operation_resolutions"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"],
            ondelete="RESTRICT",
        ),
        CheckConstraint(
            "(state = 'committed' AND observed_seq IS NOT NULL AND observed_seq BETWEEN 1 AND 4096 "
            "AND observed_payload_sha256 IS NOT NULL AND observed_event_sha256 IS NOT NULL) OR "
            "(state = 'aborted' AND observed_seq IS NULL AND observed_payload_sha256 IS NULL "
            "AND observed_event_sha256 IS NULL)", name="ck_operation_terminal_observation",
        ),
    )

    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    project_id: Mapped[str] = mapped_column(String(36), nullable=False)
    session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    evidence_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    observed_seq: Mapped[int | None]
    observed_payload_sha256: Mapped[str | None] = mapped_column(String(64))
    observed_event_sha256: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)


class OperationRecoveryAttempt(Base):
    """One automatic startup reconciliation reservation, durable across restarts."""

    __tablename__ = "operation_recovery_attempts"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "operation_id"], ["context_operations.project_id", "context_operations.id"],
            ondelete="RESTRICT",
        ),
    )

    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    project_id: Mapped[str] = mapped_column(String(36), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)
