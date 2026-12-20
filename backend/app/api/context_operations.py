from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Response, status

from app.api.engineering import ServiceDependency, PageLimit, PageOffset
from app.models.context_operation import ContextOperation
from app.schemas.context_operations import (
    ApplicationIntentCreate, ApplicationIntentResponse, OperationAbortCreate, OperationAbortResponse,
    OperationCommitCreate, OperationCommitResponse, OperationCreate, OperationResponse,
    RequestPauseResponse, SessionRequestGateResponse,
)
from app.services.context_operations import OperationEvidenceGone, OperationService
from sqlalchemy import select


router = APIRouter(prefix="/projects/{project_id}/operations", tags=["context-operation-evidence"])


@router.post("", response_model=OperationResponse, status_code=status.HTTP_201_CREATED)
def create(project_id: str, payload: OperationCreate, core: ServiceDependency):
    try:
        return OperationService(core).create(project_id, payload)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error


@router.get("", response_model=list[OperationResponse])
def list_operations(project_id: str, core: ServiceDependency, limit: PageLimit = 50, offset: PageOffset = 0):
    core.project(project_id)
    return list(core.repository.session.scalars(select(ContextOperation).where(ContextOperation.project_id == project_id)
        .order_by(ContextOperation.created_at, ContextOperation.id).offset(offset).limit(limit)))


@router.get("/request-gate", response_model=SessionRequestGateResponse)
def request_gate(project_id: str, session_id: Annotated[str, Query(min_length=1, max_length=255)],
                 response: Response, core: ServiceDependency) -> SessionRequestGateResponse:
    pause = OperationService(core).request_pause(project_id, session_id)
    response.headers["Cache-Control"] = "no-store"
    return SessionRequestGateResponse(project_id=project_id, session_id=session_id, pause=pause)


@router.put("/{operation_id}/request-pause", response_model=RequestPauseResponse)
def arm_request_pause(project_id: str, operation_id: str, response: Response, core: ServiceDependency):
    try:
        pause = OperationService(core).arm_request_pause(project_id, operation_id)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error
    response.headers["Cache-Control"] = "no-store"
    return pause


@router.get("/{operation_id}", response_model=OperationResponse)
def audit(project_id: str, operation_id: str, core: ServiceDependency):
    return OperationService(core).operation(project_id, operation_id)


@router.get("/{operation_id}/evidence")
def evidence(project_id: str, operation_id: str, response: Response, core: ServiceDependency):
    try:
        value = OperationService(core).evidence(project_id, operation_id)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error
    response.headers["Cache-Control"] = "no-store"
    return value


@router.get("/{operation_id}/application-intent", response_model=ApplicationIntentResponse | None)
def application_intent(project_id: str, operation_id: str, response: Response, core: ServiceDependency):
    value = OperationService(core).application_intent(project_id, operation_id)
    response.headers["Cache-Control"] = "no-store"
    return value


@router.put("/{operation_id}/application-intent", response_model=ApplicationIntentResponse)
def record_application_intent(project_id: str, operation_id: str, payload: ApplicationIntentCreate,
                              response: Response, core: ServiceDependency):
    try:
        value = OperationService(core).record_application_intent(project_id, operation_id, payload)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error
    response.headers["Cache-Control"] = "no-store"
    return value


@router.get("/{operation_id}/resolution", response_model=OperationCommitResponse | OperationAbortResponse | None)
def resolution(project_id: str, operation_id: str, response: Response, core: ServiceDependency):
    value = OperationService(core).resolution(project_id, operation_id)
    response.headers["Cache-Control"] = "no-store"
    return value


@router.put("/{operation_id}/commit", response_model=OperationCommitResponse)
def record_commit(project_id: str, operation_id: str, payload: OperationCommitCreate,
                  response: Response, core: ServiceDependency):
    try:
        value = OperationService(core).record_commit(project_id, operation_id, payload)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error
    response.headers["Cache-Control"] = "no-store"
    return value


@router.put("/{operation_id}/abort", response_model=OperationAbortResponse)
def abort_unapplied(project_id: str, operation_id: str, payload: OperationAbortCreate,
                    response: Response, core: ServiceDependency):
    value = OperationService(core).abort_unapplied(project_id, operation_id, payload)
    response.headers["Cache-Control"] = "no-store"
    return value


@router.post("/{operation_id}/recovery-attempt", status_code=status.HTTP_204_NO_CONTENT)
def reserve_recovery(project_id: str, operation_id: str, core: ServiceDependency):
    try:
        OperationService(core).reserve_recovery(project_id, operation_id)
    except OperationEvidenceGone as error:
        raise HTTPException(410, str(error)) from error
    return Response(status_code=status.HTTP_204_NO_CONTENT, headers={"Cache-Control": "no-store"})
