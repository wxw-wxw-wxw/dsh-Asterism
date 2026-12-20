from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.models.context_operation import (
    ContextOperation, OperationApplicationIntent, OperationEventRef, OperationParentRef, OperationResolution,
    SessionRequestPause,
)
from app.models.memory import utc_now


class OperationRepository:
    """All mutations participate in the caller's existing engineering write transaction."""

    def __init__(self, session: Session):
        self.session = session

    def get(self, project_id: str, operation_id: str) -> ContextOperation | None:
        return self.session.scalar(select(ContextOperation).where(
            ContextOperation.project_id == project_id, ContextOperation.id == operation_id,
        ).execution_options(populate_existing=True))

    def request_pause(self, project_id: str, session_id: str) -> SessionRequestPause | None:
        return self.session.get(SessionRequestPause, (project_id, session_id), populate_existing=True)

    def application_intent(self, project_id: str, operation_id: str) -> OperationApplicationIntent | None:
        return self.session.scalar(select(OperationApplicationIntent).where(
            OperationApplicationIntent.project_id == project_id,
            OperationApplicationIntent.operation_id == operation_id,
        ).execution_options(populate_existing=True))

    def resolution(self, project_id: str, operation_id: str) -> OperationResolution | None:
        return self.session.scalar(select(OperationResolution).where(
            OperationResolution.project_id == project_id, OperationResolution.operation_id == operation_id,
        ).execution_options(populate_existing=True))

    def ancestors(self, project_id: str, operation_id: str) -> set[str]:
        chain = select(ContextOperation.id.label("operation_id")).where(
            ContextOperation.project_id == project_id, ContextOperation.id == operation_id,
        ).cte(recursive=True)
        chain = chain.union(select(OperationParentRef.parent_operation_id).join(
            chain, OperationParentRef.operation_id == chain.c.operation_id,
        ).where(OperationParentRef.project_id == project_id))
        return set(self.session.scalars(select(chain.c.operation_id)))

    def purge_for_event(self, project_id: str, event_id: str) -> None:
        # Walk descendants BEFORE the event's FK cascade removes its direct references.
        affected = select(OperationEventRef.operation_id).where(
            OperationEventRef.project_id == project_id, OperationEventRef.event_id == event_id,
        ).cte(recursive=True)
        affected = affected.union(select(OperationParentRef.operation_id).join(
            affected, OperationParentRef.parent_operation_id == affected.c.operation_id,
        ).where(OperationParentRef.project_id == project_id))
        self.session.execute(update(ContextOperation).where(
            ContextOperation.project_id == project_id,
            ContextOperation.id.in_(select(affected.c.operation_id)),
            ContextOperation.evidence_state == "available",
        ).values(evidence_body=None, evidence_state="purged", purged_at=utc_now(), purged_by_event_id=event_id)
          .execution_options(synchronize_session="fetch"))
