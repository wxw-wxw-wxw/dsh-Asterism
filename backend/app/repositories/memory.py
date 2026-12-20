from collections.abc import Mapping

from sqlalchemy import Select, select
from sqlalchemy.orm import Session

from app.models.memory import MemoryItem, utc_now
from app.models.me import PersonalMemory
from app.schemas.memory import MemoryCreate, MemoryStatus, MemoryType


class MemoryRepository:
    """Store and retrieve MemoryItem records from SQLite."""

    def __init__(self, session: Session) -> None:
        self.session = session

    def create(self, payload: MemoryCreate) -> MemoryItem:
        memory = MemoryItem(**payload.model_dump(mode="json"))
        self.session.add(memory)
        self.session.commit()
        self.session.refresh(memory)
        return memory

    def list(
        self,
        *,
        memory_type: MemoryType | None = None,
        status: MemoryStatus | None = None,
        scope_type: str | None = None,
        scope_id: str | None = None,
    ) -> list[MemoryItem]:
        statement: Select[tuple[MemoryItem]] = select(MemoryItem).where(
            ~select(PersonalMemory.memory_id).where(PersonalMemory.memory_id == MemoryItem.id).exists(),
        ).order_by(
            MemoryItem.id
        )
        if memory_type is not None:
            statement = statement.where(MemoryItem.type == memory_type.value)
        if status is not None:
            statement = statement.where(MemoryItem.status == status.value)
        if scope_type is not None:
            statement = statement.where(MemoryItem.scope_type == scope_type)
        if scope_id is not None:
            statement = statement.where(MemoryItem.scope_id == scope_id)
        return list(self.session.scalars(statement))

    def get(self, memory_id: int) -> MemoryItem | None:
        if self.session.get(PersonalMemory, memory_id) is not None:
            return None
        return self.session.get(MemoryItem, memory_id)

    def save(
        self, memory: MemoryItem, changes: Mapping[str, object]
    ) -> MemoryItem:
        for field, value in changes.items():
            setattr(memory, field, value)
        memory.version += 1
        memory.updated_at = utc_now()
        self.session.commit()
        self.session.refresh(memory)
        return memory

    def delete(self, memory: MemoryItem) -> None:
        self.session.delete(memory)
        self.session.commit()
