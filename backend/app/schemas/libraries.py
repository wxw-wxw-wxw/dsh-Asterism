from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.schemas.engineering import Label, RequestModel, UTCTime

# DSH mints session-<uuid> for native sessions. Keep the prefix so the same
# UUID supplied by a launcher remains a distinct source and authorization scope.
NativeSessionId = UUID | Annotated[str, Field(pattern=r"^session-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")]


class LibraryCreate(RequestModel):
    name: Label = Field(max_length=255)
    kind: Literal["project", "custom"] = "custom"


class LibraryRename(RequestModel):
    name: Label = Field(max_length=255, pattern=r"^[^\x00-\x1f\x7f]+$")
    expected_name: Label = Field(max_length=255)


class LibraryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    kind: Literal["project", "chat", "custom"] = Field(validation_alias="library_kind")
    root_path: str | None
    capture_enabled: bool
    created_at: UTCTime
    updated_at: UTCTime


class SessionLibraryPut(RequestModel):
    workspace_root: Label
    library_id: UUID | None = None
    new_library_name: Label | None = Field(default=None, max_length=255)
    workspace_library_name: Label | None = Field(default=None, max_length=255)
    expected_library_id: UUID | None = None

    @model_validator(mode="after")
    def one_library_choice(self):
        if sum(value is not None for value in (self.library_id, self.new_library_name, self.workspace_library_name)) != 1:
            raise ValueError("Choose the workspace default, one existing library or a new independent library.")
        return self


class SessionLibraryResponse(BaseModel):
    session_id: str
    workspace_root: str
    library: LibraryResponse


class PromptLibraryPut(RequestModel):
    library_id: UUID


class PromptLibraryResponse(SessionLibraryResponse):
    request_id: str


class ArchiveCorrection(RequestModel):
    library_id: UUID
    expected_updated_at: UTCTime
    seal_current: bool = Field(default=False, strict=True)


class PromptIntentPut(RequestModel):
    intent: Literal["chat", "project", "uncertain"]


class PromptIntentResponse(PromptIntentPut):
    session_id: str
    request_id: str
