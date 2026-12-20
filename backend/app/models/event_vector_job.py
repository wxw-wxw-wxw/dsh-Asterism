from datetime import datetime
from typing import Literal

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, ForeignKeyConstraint, Index, Integer, String, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.engineering import new_id
from app.models.memory import utc_now


VECTOR_INPUT_FORMAT = "title-summary-v1"
VectorFailureStage = Literal["embedding", "chroma_write", "chroma_verify"]


class EventVectorJob(Base):
    """Durable, body-free work registered when an engineering event is sealed."""

    __tablename__ = "event_vector_jobs"
    __table_args__ = (
        ForeignKeyConstraint(["project_id", "event_id"], ["engineering_events.project_id", "engineering_events.id"],
                             ondelete="CASCADE", name="fk_vector_job_event_scope"),
        UniqueConstraint("project_id", "event_id", "input_format", "input_sha256", "model_key", "dimensions",
                         name="uq_vector_job_bound_input"),
        # SQLite UNIQUE permits several NULL model keys; allow just one unbound job for each input.
        Index("uq_vector_job_unbound_input", "project_id", "event_id", "input_format", "input_sha256",
              unique=True, sqlite_where=text("model_key IS NULL")),
        CheckConstraint("length(input_sha256) = 64", name="ck_vector_job_input_hash"),
        CheckConstraint("(model_key IS NULL AND dimensions IS NULL) OR "
                        "(model_key IS NOT NULL AND dimensions IS NOT NULL AND dimensions > 0)",
                        name="ck_vector_job_model_binding"),
        CheckConstraint("state IN ('pending', 'failed', 'ready')", name="ck_vector_job_state"),
        CheckConstraint("(last_error_stage IS NULL AND last_error_code IS NULL AND last_failed_at IS NULL) OR "
                        "(last_error_stage IS NOT NULL AND last_error_code IS NOT NULL AND last_failed_at IS NOT NULL)",
                        name="ck_vector_job_failure_fields"),
        CheckConstraint("state <> 'failed' OR last_error_stage IS NOT NULL", name="ck_vector_job_failed_reason"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(String(36), nullable=False)
    event_id: Mapped[str] = mapped_column(String(36), nullable=False)
    input_format: Mapped[str] = mapped_column(String(32), nullable=False, default=VECTOR_INPUT_FORMAT)
    input_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    model_key: Mapped[str | None] = mapped_column(String(255))
    dimensions: Mapped[int | None] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    last_error_stage: Mapped[str | None] = mapped_column(String(24))
    last_error_code: Mapped[str | None] = mapped_column(String(64))
    last_failed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)


class EventVectorJobClaim(Base):
    """One replaceable, expiring worker credential per durable vector job."""

    __tablename__ = "event_vector_job_claims"

    job_id: Mapped[str] = mapped_column(ForeignKey("event_vector_jobs.id", ondelete="CASCADE"), primary_key=True)
    token: Mapped[str] = mapped_column(String(36), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class EventVectorCleanupTask(Base):
    """A pending Chroma deletion target that survives the source event's deletion."""

    __tablename__ = "event_vector_cleanup_tasks"
    __table_args__ = (CheckConstraint("dimensions > 0", name="ck_vector_cleanup_dimensions"),)

    # Retain the address independently of the source event and its indexing jobs.
    project_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    event_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    model_key: Mapped[str] = mapped_column(String(255), primary_key=True)
    dimensions: Mapped[int] = mapped_column(Integer, primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)


class VectorStoreBinding(Base):
    """The one Chroma library that belongs to this SQLite database."""

    __tablename__ = "vector_store_binding"
    __table_args__ = (CheckConstraint("id = 1", name="ck_vector_store_binding_singleton"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    store_id: Mapped[str] = mapped_column(String(36), nullable=False)


class VectorReconciliationSchedule(Base):
    """Persist the next daily scan across backend restarts."""

    __tablename__ = "vector_reconciliation_schedule"
    __table_args__ = (CheckConstraint("id = 1", name="ck_vector_reconciliation_schedule_singleton"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    next_scan_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
