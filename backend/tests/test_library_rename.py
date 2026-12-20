from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.database import Base
from app.models.engineering import Project
from app.repositories.engineering import EngineeringRepository
from app.schemas.libraries import LibraryCreate, LibraryRename
from app.services.engineering import EngineeringService
from tests.test_chat_event_moves import chat_event


@pytest.mark.parametrize("kind", ["project", "custom"])
def test_rename_preserves_identity_and_capture_revision_and_rejects_stale_names(client, kind):
    def create():
        return client.post("/libraries", json={"name": "Notes", "kind": kind}).json()
    first, second = create(), create()
    path = "/libraries/" + first["id"]
    change = {"name": "数据库笔记", "expected_name": "Notes"}
    assert client.patch(path, json=change).json() == {**first, "name": "数据库笔记"}
    assert client.patch(path, json={**change, "name": "stale"}).status_code == 409
    assert client.get("/libraries/" + second["id"]).json() == second
    for name in [" ", "a" * 256, "line\nbreak", "b\0d"]:
        assert client.patch(path, json={"name": name, "expected_name": "数据库笔记"}).status_code == 422
    assert client.patch(path, json={**change, "capture_enabled": True}).status_code == 422
    assert client.get(path).json()["name"] == "数据库笔记"


def test_rename_retains_workspace_default_and_accepted_turns(client, db_session, tmp_path):
    binding, owner, chat, event_id, _ = chat_event(client, db_session, tmp_path)
    change = {"name": "My chat", "expected_name": "Chat"}
    assert client.patch("/libraries/" + chat, json=change).status_code == 409
    dest = binding + "/archive/close"
    assert client.post(dest, json={"expected_current_event_id": event_id}).status_code == 200
    event = f"/libraries/{chat}/events/{event_id}"
    move = {"library_id": owner["id"], "expected_updated_at": client.get(event).json()["updated_at"]}
    assert client.post(event + "/archive-destination", json=move).status_code == 200
    path = "/libraries/" + owner["id"]
    overview = client.get(path + "/overview").json()
    original = client.get(f"{path}/events/{event_id}/source-page").json()
    assert overview["event_count"] == overview["turn_count"] == 1
    assert client.patch(path, json={"expected_name": owner["name"], "name": "Revised"}).status_code == 200
    assert client.get(binding).json()["library"] == {**owner, "name": "Revised"}
    assert client.get(path + "/overview").json() == overview
    assert client.get(f"{path}/events/{event_id}/source-page").json() == original
    root = {"workspace_root": str(tmp_path), "workspace_library_name": "Default"}
    bound = client.put("/session-library-bindings/" + str(uuid4()), json=root).json()["library"]
    default = "/libraries/" + bound["id"]
    assert client.patch(default, json={"name": "Renamed", "expected_name": "Default"}).status_code == 200
    assert client.put("/session-library-bindings/" + str(uuid4()), json=root).json()["library"] == {
        **bound, "name": "Renamed"}


def test_rename_survives_sqlite_reopen(tmp_path):
    url = f"sqlite:///{tmp_path / 'library.db'}"
    engine = create_engine(url)
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as session:
        service = EngineeringService(EngineeringRepository(session))
        identity = service.create_library(LibraryCreate(name="old")).id
        service.rename_library(identity, LibraryRename(expected_name="old", name="new"))
    engine.dispose()
    engine = create_engine(url)
    with Session(engine) as session:
        assert session.get(Project, identity).name == "new"
    engine.dispose()
