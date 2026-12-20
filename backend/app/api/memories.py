from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.repositories.memory import MemoryRepository
from app.schemas.memory import (
    MemoryCreate,
    MemoryResponse,
    MemoryStatus,
    MemoryType,
    MemoryUpdate,
)
from app.services.memory import (
    InvalidMemoryTransitionError,
    MemoryNotFoundError,
    MemoryService,
)


router = APIRouter(prefix="/memories", tags=["memories"])


def get_memory_service(db: Annotated[Session, Depends(get_db)]) -> MemoryService:
    return MemoryService(MemoryRepository(db))


MemoryServiceDependency = Annotated[MemoryService, Depends(get_memory_service)]


def not_found(memory_id: int) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"Memory {memory_id} was not found.",
    )


@router.post("", response_model=MemoryResponse, status_code=status.HTTP_201_CREATED)
def create_memory(
    payload: MemoryCreate, service: MemoryServiceDependency
) -> MemoryResponse:
    return MemoryResponse.model_validate(service.create(payload))


@router.get("", response_model=list[MemoryResponse])
def list_memories(
    service: MemoryServiceDependency,
    memory_type: Annotated[MemoryType | None, Query(alias="type")] = None,
    memory_status: Annotated[MemoryStatus | None, Query(alias="status")] = None,
    scope_type: str | None = None,
    scope_id: str | None = None,
) -> list[MemoryResponse]:
    memories = service.list(
        memory_type=memory_type,
        status=memory_status,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    return [MemoryResponse.model_validate(memory) for memory in memories]


@router.get("/{memory_id}", response_model=MemoryResponse)
def get_memory(memory_id: int, service: MemoryServiceDependency) -> MemoryResponse:
    try:
        return MemoryResponse.model_validate(service.get(memory_id))
    except MemoryNotFoundError as error:
        raise not_found(memory_id) from error


@router.patch("/{memory_id}", response_model=MemoryResponse)
def update_memory(
    memory_id: int, payload: MemoryUpdate, service: MemoryServiceDependency
) -> MemoryResponse:
    try:
        return MemoryResponse.model_validate(service.update(memory_id, payload))
    except MemoryNotFoundError as error:
        raise not_found(memory_id) from error


@router.post("/{memory_id}/release", response_model=MemoryResponse)
def release_memory(
    memory_id: int, service: MemoryServiceDependency
) -> MemoryResponse:
    try:
        return MemoryResponse.model_validate(service.release(memory_id))
    except MemoryNotFoundError as error:
        raise not_found(memory_id) from error
    except InvalidMemoryTransitionError as error:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=str(error)
        ) from error


@router.post("/{memory_id}/reactivate", response_model=MemoryResponse)
def reactivate_memory(
    memory_id: int, service: MemoryServiceDependency
) -> MemoryResponse:
    try:
        return MemoryResponse.model_validate(service.reactivate(memory_id))
    except MemoryNotFoundError as error:
        raise not_found(memory_id) from error
    except InvalidMemoryTransitionError as error:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=str(error)
        ) from error


@router.delete("/{memory_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_memory(memory_id: int, service: MemoryServiceDependency) -> Response:
    try:
        service.delete(memory_id)
    except MemoryNotFoundError as error:
        raise not_found(memory_id) from error
    return Response(status_code=status.HTTP_204_NO_CONTENT)
