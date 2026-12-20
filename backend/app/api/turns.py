from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path

from app.api.engineering import ServiceDependency
from app.schemas.engineering import EventResponse
from app.schemas.turns import ReceiptResponse, StreamClose, StreamResponse, TurnApply
from app.services.turns import TurnService


router = APIRouter(prefix="/projects/{project_id}/streams", tags=["engineering-turns"])


def turn_service(core: ServiceDependency) -> TurnService:
    return TurnService(core)


TurnDependency = Annotated[TurnService, Depends(turn_service)]
SessionPath = Annotated[str, Path(min_length=1, max_length=255)]


@router.get("/{session_id}", response_model=StreamResponse)
def state(project_id: str, session_id: SessionPath, service: TurnDependency):
    return service.state(project_id, session_id)


@router.get("/{session_id}/turns/{end_seq}", response_model=ReceiptResponse)
def receipt(project_id: str, session_id: SessionPath, end_seq: Annotated[int, Path(ge=0)], service: TurnDependency):
    return service.receipt(project_id, session_id, end_seq)


@router.post("/{session_id}/turns", response_model=ReceiptResponse)
def apply_turn(project_id: str, session_id: SessionPath, payload: TurnApply, service: TurnDependency):
    result = service.apply(project_id, session_id, payload)
    if result.status == "deleted":
        raise HTTPException(410, "The archived event was deleted; this turn will not be replayed.")
    return result


@router.post("/{session_id}/close", response_model=EventResponse)
def close(project_id: str, session_id: SessionPath, payload: StreamClose, service: TurnDependency):
    return EventResponse.model_validate(service.close(project_id, session_id, payload))
