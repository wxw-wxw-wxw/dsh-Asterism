from app.models.memory import MemoryItem, utc_now
from app.repositories.memory import MemoryRepository
from app.schemas.memory import MemoryCreate, MemoryStatus, MemoryType, MemoryUpdate


class MemoryNotFoundError(Exception):
    """Raised when a requested memory does not exist."""


class InvalidMemoryTransitionError(Exception):
    """Raised when a lifecycle transition starts from an invalid state."""


class MemoryService:
    """Coordinate Memory Core persistence and lifecycle rules."""

    def __init__(self, repository: MemoryRepository) -> None:
        self.repository = repository

    def create(self, payload: MemoryCreate) -> MemoryItem:
        return self.repository.create(payload)

    def list(
        self,
        *,
        memory_type: MemoryType | None = None,
        status: MemoryStatus | None = None,
        scope_type: str | None = None,
        scope_id: str | None = None,
    ) -> list[MemoryItem]:
        return self.repository.list(
            memory_type=memory_type,
            status=status,
            scope_type=scope_type,
            scope_id=scope_id,
        )

    def get(self, memory_id: int) -> MemoryItem:
        memory = self.repository.get(memory_id)
        if memory is None:
            raise MemoryNotFoundError(memory_id)
        return memory

    def update(self, memory_id: int, payload: MemoryUpdate) -> MemoryItem:
        memory = self.get(memory_id)
        changes = payload.model_dump(exclude_unset=True)
        for non_nullable_field in ("title", "content", "priority", "scope_type"):
            if changes.get(non_nullable_field) is None:
                changes.pop(non_nullable_field, None)
        if not changes:
            return memory
        return self.repository.save(memory, changes)

    def release(self, memory_id: int) -> MemoryItem:
        memory = self.get(memory_id)
        if memory.status != MemoryStatus.ACTIVE.value:
            raise InvalidMemoryTransitionError(
                f"Memory {memory_id} must be active before release."
            )
        return self.repository.save(
            memory,
            {
                "status": MemoryStatus.RELEASED.value,
                "released_at": utc_now(),
            },
        )

    def reactivate(self, memory_id: int) -> MemoryItem:
        memory = self.get(memory_id)
        if memory.status != MemoryStatus.RELEASED.value:
            raise InvalidMemoryTransitionError(
                f"Memory {memory_id} must be released before reactivation."
            )
        return self.repository.save(
            memory,
            {
                "status": MemoryStatus.ACTIVE.value,
                "released_at": None,
            },
        )

    def delete(self, memory_id: int) -> None:
        memory = self.get(memory_id)
        self.repository.delete(memory)
