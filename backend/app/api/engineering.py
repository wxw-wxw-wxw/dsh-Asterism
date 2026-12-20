from collections.abc import Generator
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import AwareDatetime
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import get_db
from app.repositories.engineering import EngineeringRepository
from app.schemas.engineering import (
    EventCreate, EventResponse, EventSeal, EventUpdate, EventVectorIndexStatus,
    ProjectCreate, ProjectResponse, ProjectUpdate,
    RecordBatch, RecordReceipt, RecordResponse, TimelineResponse, WorkingSummaryUpdate,
)
from app.schemas.retrieval import TimelineQuery
from app.services.engineering import (
    EngineeringConflictError, EngineeringNotFoundError,
    EngineeringService, EngineeringValidationError,
)
from app.services.retrieval import RetrievalService


router = APIRouter(prefix="/projects", tags=["engineering"])


def get_engineering_service(db: Annotated[Session, Depends(get_db)]) -> Generator[EngineeringService, None, None]:
    try:
        yield EngineeringService(EngineeringRepository(db))
    except EngineeringNotFoundError as error:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(error)) from error
    except EngineeringConflictError as error:
        raise HTTPException(status.HTTP_409_CONFLICT, str(error)) from error
    except EngineeringValidationError as error:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from error
    except IntegrityError as error:
        # Keep SQL parameters and source bodies out of public error responses.
        raise HTTPException(status.HTTP_409_CONFLICT, "The operation conflicts with an existing record or project scope.") from error


ServiceDependency = Annotated[EngineeringService, Depends(get_engineering_service)]
PageLimit = Annotated[int, Query(ge=1, le=200)]
PageOffset = Annotated[int, Query(ge=0)]


@router.post("", response_model=ProjectResponse, status_code=status.HTTP_201_CREATED)
def create_project(payload: ProjectCreate, service: ServiceDependency) -> ProjectResponse:
    return ProjectResponse.model_validate(service.create_project(payload))


@router.get("", response_model=list[ProjectResponse])
def list_projects(service: ServiceDependency) -> list[ProjectResponse]:
    return [ProjectResponse.model_validate(row) for row in service.projects()]


@router.get("/{project_id}", response_model=ProjectResponse)
def get_project(project_id: str, service: ServiceDependency) -> ProjectResponse:
    return ProjectResponse.model_validate(service.project(project_id))


@router.patch("/{project_id}", response_model=ProjectResponse)
def update_project(project_id: str, payload: ProjectUpdate, service: ServiceDependency) -> ProjectResponse:
    return ProjectResponse.model_validate(service.update_project(project_id, payload))


@router.post("/{project_id}/events", response_model=EventResponse, status_code=status.HTTP_201_CREATED)
def create_event(project_id: str, payload: EventCreate, service: ServiceDependency) -> EventResponse:
    return EventResponse.model_validate(service.create_event(project_id, payload))


@router.get("/{project_id}/events", response_model=list[EventResponse])
def list_events(project_id: str, service: ServiceDependency,
                status: Literal["active", "released", "all"] = "active",
                phase: Literal["open", "sealed"] | None = None,
                limit: PageLimit = 50, offset: PageOffset = 0) -> list[EventResponse]:
    return [EventResponse.model_validate(row) for row in service.events(project_id, status, phase, limit, offset)]


@router.get("/{project_id}/timeline", response_model=TimelineResponse, response_model_exclude_unset=True)
def timeline(project_id: str, query: Annotated[TimelineQuery, Query()],
             service: ServiceDependency, response: Response) -> TimelineResponse:
    response.headers["Cache-Control"] = "no-store"
    return RetrievalService(service).timeline(project_id, query)


@router.get("/{project_id}/events/{event_id}", response_model=EventResponse)
def get_event(project_id: str, event_id: str, service: ServiceDependency) -> EventResponse:
    return EventResponse.model_validate(service.event(project_id, event_id))


@router.get("/{project_id}/events/{event_id}/vector-index", response_model=EventVectorIndexStatus)
def vector_index_status(project_id: str, event_id: str, service: ServiceDependency,
                        response: Response) -> EventVectorIndexStatus:
    response.headers["Cache-Control"] = "no-store"
    return service.vector_index_status(project_id, event_id)


@router.patch("/{project_id}/events/{event_id}", response_model=EventResponse)
def update_event(project_id: str, event_id: str, payload: EventUpdate, service: ServiceDependency,
                 expected_updated_at: AwareDatetime | None = None) -> EventResponse:
    return EventResponse.model_validate(service.update_event(
        project_id, event_id, payload, expected_updated_at=expected_updated_at,
    ))


@router.put("/{project_id}/events/{event_id}/working-summary", response_model=EventResponse)
def update_working_summary(project_id: str, event_id: str, payload: WorkingSummaryUpdate, service: ServiceDependency) -> EventResponse:
    return EventResponse.model_validate(service.update_working_summary(project_id, event_id, payload))


@router.post("/{project_id}/events/{event_id}/records", response_model=RecordReceipt)
def append_records(project_id: str, event_id: str, payload: RecordBatch, service: ServiceDependency) -> RecordReceipt:
    return service.append_records(project_id, event_id, payload)


@router.get("/{project_id}/events/{event_id}/records", response_model=list[RecordResponse])
def list_records(project_id: str, event_id: str, service: ServiceDependency,
                 limit: PageLimit = 50, offset: PageOffset = 0) -> list[RecordResponse]:
    return [RecordResponse.model_validate(row) for row in service.records(project_id, event_id, limit, offset)]


@router.get("/{project_id}/events/{event_id}/records/{record_id}", response_model=RecordResponse)
def get_record(project_id: str, event_id: str, record_id: str, service: ServiceDependency) -> RecordResponse:
    return RecordResponse.model_validate(service.record(project_id, event_id, record_id))


@router.post("/{project_id}/events/{event_id}/seal", response_model=EventResponse)
def seal_event(project_id: str, event_id: str, payload: EventSeal, service: ServiceDependency) -> EventResponse:
    return EventResponse.model_validate(service.seal(project_id, event_id, payload))


@router.post("/{project_id}/events/{event_id}/release", response_model=EventResponse)
def release_event(project_id: str, event_id: str, service: ServiceDependency,
                  expected_updated_at: AwareDatetime | None = None) -> EventResponse:
    return EventResponse.model_validate(service.transition(
        project_id, event_id, release=True, expected_updated_at=expected_updated_at,
    ))


@router.post("/{project_id}/events/{event_id}/reactivate", response_model=EventResponse)
def reactivate_event(project_id: str, event_id: str, service: ServiceDependency,
                     expected_updated_at: AwareDatetime | None = None) -> EventResponse:
    return EventResponse.model_validate(service.transition(
        project_id, event_id, release=False, expected_updated_at=expected_updated_at,
    ))


@router.delete("/{project_id}/events/{event_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_event(project_id: str, event_id: str, service: ServiceDependency,
                 expected_updated_at: AwareDatetime | None = None) -> Response:
    service.delete(project_id, event_id, expected_updated_at=expected_updated_at)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
