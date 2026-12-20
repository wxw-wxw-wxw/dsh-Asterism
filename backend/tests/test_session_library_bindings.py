from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.database import Base, configure_sqlite_foreign_keys
from app.models.context_operation import ContextOperation, OperationEventRef
from app.models.engineering import Project
from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob
from app.main import app
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import VectorCandidate
from app.schemas.libraries import SessionLibraryPut
from app.services.engineering import EngineeringService
from tests.test_engineering import SUMMARY, project
from tests.test_retrieval import close, turn


def test_two_concurrent_first_sessions_create_one_default(tmp_path):
    engine = create_engine("sqlite:///" + (tmp_path / "bindings.db").as_posix())
    configure_sqlite_foreign_keys(engine)
    gate = Barrier(2, timeout=5)

    def enroll(session_id):
        with Session(engine) as db:
            service = EngineeringService(EngineeringRepository(db))
            gate.wait()
            return service.bind_session_library(session_id, SessionLibraryPut(
                workspace_root=str(tmp_path), workspace_library_name="Test")).library.id

    try:
        Base.metadata.create_all(engine)
        with ThreadPoolExecutor(max_workers=2) as workers:
            assert len(set(workers.map(enroll, [str(uuid4()), str(uuid4())]))) == 1
        with Session(engine) as db:
            assert len(list(db.scalars(select(Project)))) == 1
    finally:
        engine.dispose()


def test_native_session_keeps_prefix_across_binding_and_prompt_scopes(client, tmp_path):
    suffix, request = str(uuid4()), str(uuid4())
    native = f"session-{suffix}"
    endpoint = f"/session-library-bindings/{native}"
    default = {"workspace_root": str(tmp_path), "workspace_library_name": "Native"}
    assert client.put(endpoint, json=default).json()["session_id"] == native
    assert client.get(f"/session-library-bindings/{suffix}").status_code == 404
    assert client.get(f"/session-library-bindings/session-{native}").status_code == 422
    assert client.get(endpoint + "/archive").status_code == 200
    assert client.put(endpoint + "/intents/" + request, json={"intent": "project"}).json()["session_id"] == native
    assert client.get("/me/sessions/" + native).status_code == 200
    grant = "/knowledge/sessions/" + native + "/prompts/6b6e6f77-6c67-" + request[14:]
    assert client.put(grant).json()["session_id"] == native
    assert client.get(grant.replace("session-", "")).status_code == 404


def test_workspace_default_is_directory_scoped_and_never_overwrites_manual_choices(client, tmp_path):
    one, two, three = [f"/session-library-bindings/{uuid4()}" for _ in range(3)]
    other = tmp_path / "other"
    other.mkdir()
    default = {"workspace_root": str(tmp_path), "workspace_library_name": "Orbit"}
    first = client.put(one, json=default).json()["library"]
    assert first["kind"] == "project"
    assert client.put(two, json={**default, "workspace_library_name": "Renamed"}).json()["library"] == first
    foreign = {**default, "workspace_root": str(other)}
    assert client.put(three, json=foreign).json()["library"]["id"] != first["id"]
    assert [row["id"] for row in client.get(one + "/options").json()["libraries"]] == [first["id"]]
    assert client.put(one, json=foreign).status_code == 409
    assert len(client.get("/libraries").json()) == 2

    change = {"workspace_root": str(tmp_path), "new_library_name": "Personal", "expected_library_id": first["id"]}
    manual = client.put(one, json=change).json()["library"]
    assert manual["root_path"] is None
    assert client.put(one, json=default).json()["library"] == manual
    assert client.put(one, json=change).status_code == 409
    assert len(client.get("/libraries").json()) == 3
    assert client.get(two).json()["library"] == first
    assert client.put(one, json={**default, "expected_library_id": manual["id"]}).json()["library"] == first
    assert client.put(one, json={**default, "library_id": manual["id"]}).status_code == 422


def test_workspace_default_reuses_existing_root_and_keeps_explicit_choice(client, tmp_path):
    path = f"/session-library-bindings/{uuid4()}"
    legacy = client.post("/projects", json={"name": "Existing", "root_path": str(tmp_path)}).json()
    default = {"workspace_root": str(tmp_path), "workspace_library_name": "Default"}
    assert client.put(path, json=default).json()["library"]["id"] == legacy["id"]
    assert client.put(path, json={"workspace_root": str(tmp_path), "new_library_name": "Other"}).status_code == 409
    assert len(client.get("/libraries").json()) == 1


def test_create_and_reuse_bindings_from_one_workspace(client, tmp_path):
    first = f"/session-library-bindings/{uuid4()}"
    second = f"/session-library-bindings/{uuid4()}"
    body = {"workspace_root": str(tmp_path), "new_library_name": "  First project  "}
    assert client.get(first).status_code == 404
    response = client.put(first, json=body)
    assert response.status_code == 200
    binding = response.json()
    assert binding["library"]["name"] == "First project"
    assert binding["library"]["kind"] == "project"
    assert binding["library"]["root_path"] is None
    assert client.get(first).json() == binding
    assert client.put(first, json=body).json() == binding

    existing = {"workspace_root": str(tmp_path), "library_id": binding["library"]["id"]}
    assert client.put(second, json=existing).json()["library"] == binding["library"]
    assert client.put(first, json={**body, "new_library_name": "Unexpected"}).status_code == 409
    assert client.put(first, json={**body, "library_id": binding["library"]["id"]}).status_code == 422
    other = tmp_path / "other"
    other.mkdir()
    assert client.put(first, json={**existing, "workspace_root": str(other)}).status_code == 409
    assert client.get("/libraries").json() == [{**binding["library"], "capture_enabled": False}]


def test_chat_and_foreign_legacy_workspace_cannot_bind(client, db_session, tmp_path):
    chat = Project(name="Chat", library_kind="chat")
    db_session.add(chat)
    db_session.commit()
    project = client.post("/projects", json={"name": "Legacy", "root_path": str(tmp_path)}).json()
    other = tmp_path / "other"
    other.mkdir()
    path = f"/session-library-bindings/{uuid4()}"
    for id in (chat.id, project["id"]):
        assert client.put(path, json={"workspace_root": str(other), "library_id": id}).status_code == 409
    assert client.get(path).status_code == 404
    assert client.put(path, json={"workspace_root": str(tmp_path), "library_id": project["id"]}).status_code == 200


def test_agent_read_observation_follows_the_bound_library_and_prompt(client, tmp_path):
    default, selected = [project(client, tmp_path, name) for name in ("default", "selected")]
    _, receipt = turn(client, selected, text="Read for graph activity")
    close(client, selected, receipt)
    session, prompt = str(uuid4()), str(uuid4())
    base = f"/session-library-bindings/{session}"
    assert client.put(base, json={"workspace_root": default["root_path"], "library_id": default["id"]}).status_code == 200
    target = f"{base}/prompts/{prompt}"
    assert client.put(target, json={"library_id": selected["id"]}).status_code == 200
    event_id = receipt["event_id"]
    observe = {"kind": "source_read", "event_id": event_id, "observation_id": "a" * 64,
               "session_id": session, "submitted": False}
    path = f"/libraries/{selected['id']}/timeline?activity=true"

    def post(prefix, **changes):
        return client.post(prefix + "/event-usage", json={"observations": [{**observe, **changes}]}).status_code

    assert post(base) == 204  # Foreign event is ignored, even with its exact ID.
    assert post(target, session_id=str(uuid4())) == 422
    assert post(target, submitted=True) == 422
    assert client.get(path).json()["activity"] == {}
    assert post(target) == post(target) == 204
    assert client.get(path).json()["activity"][event_id]["active_days_30d"] == 1
    assert client.get(f"/projects/{selected['id']}/events/{event_id}/usage").json()["counts"] == {"source_read": 1}


def test_bound_recall_scopes_search_and_all_read_routes_even_in_one_workspace(client, db_session, tmp_path):
    libraries = []
    for name in ("first", "second"):
        owner = project(client, tmp_path, name)
        _, receipt = turn(client, owner, text=f"shared-clue {name}", keywords=["shared-clue"])
        close(client, owner, receipt)
        libraries.append((owner, receipt["event_id"]))
    other = db_session.get(Project, libraries[1][0]["id"])
    # Seed a directory-independent custom library with the same event schema.
    other.root_path, other.library_kind = None, "custom"
    db_session.commit()
    workspace = libraries[0][0]["root_path"]
    paths = [f"/session-library-bindings/{uuid4()}" for _ in libraries]
    for index, ((owner, event_id), path) in enumerate(zip(libraries, paths)):
        assert client.put(path, json={"workspace_root": workspace, "library_id": owner["id"]}).status_code == 200
        page = client.get(path + "/search", params={"q": "shared-clue"})
        assert page.status_code == 200, page.text
        assert page.headers["Cache-Control"] == "no-store"
        hits = page.json()["events"]
        assert [hit["event_id"] for hit in hits] == [event_id]
        match = hits[0]["matches"][0]
        assert match["metadata_path"].startswith(path + "/")
        metadata = client.get(match["metadata_path"], params={"q": "shared-clue"})
        assert metadata.json()["source_anchor"] == {"record_offset": 1, "text_offset": 0}
        source = client.get(match["records_path"]).json()
        assert source[1]["raw_event"]["data"]["content"][0]["text"] == f"shared-clue {('first', 'second')[index]}"
        foreign = libraries[1 - index][1]
        for suffix in ("", "/records", "/turns/session-fixture/2", "/turns/session-fixture/2/records"):
            assert client.get(f"{path}/events/{foreign}{suffix}").status_code == 404
        assert client.get(path + "/search", params={"q": "shared-clue", "event_id": foreign}).json()["events"] == []
        assert client.get(path + "/search", params={"q": "shared-clue", "library_id": owner["id"]}).status_code == 422

    owner, event_id = libraries[0]
    assert client.post(f"/projects/{owner['id']}/events/{event_id}/release").status_code == 200
    assert client.get(paths[0] + "/search", params={"q": "shared-clue", "status": "all"}).json()["events"] == []
    assert client.get(paths[0] + f"/events/{event_id}/records").status_code == 404
    assert client.get(f"/session-library-bindings/{uuid4()}/search", params={"q": "shared-clue"}).status_code == 404
    custom, custom_event = libraries[1]
    catalog = f"/libraries/{custom['id']}"
    page = client.get(catalog + "/timeline", params={"q": "shared-clue", "from_time": "2023-01-01T00:00:00Z",
                                                   "until_time": "2024-01-01T00:00:00Z"})
    assert page.status_code == 200, page.text
    assert [item["id"] for item in page.json()["events"]] == [custom_event]
    assert client.get(catalog + f"/events/{custom_event}/source-page").json()["records"][0]["text"] == "shared-clue second"


def test_prompt_selection_is_idempotent_isolated_and_does_not_change_the_default(client, tmp_path):
    first, second = [project(client, tmp_path, name) for name in ("default", "override")]
    _, receipt = turn(client, second, text="selection evidence", keywords=["selection"])
    close(client, second, receipt)
    paths = [f"/session-library-bindings/{uuid4()}" for _ in range(2)]
    for path in paths:
        assert client.put(path, json={"workspace_root": first["root_path"], "library_id": first["id"]}).status_code == 200
    request = str(uuid4())
    selected, foreign = (f"{path}/prompts/{request}" for path in paths)
    payload = {"library_id": second["id"]}
    response = client.put(selected, json=payload)
    assert response.status_code == 200, response.text
    assert response.json()["request_id"] == request
    assert client.put(selected, json=payload).json() == response.json()
    assert client.put(selected, json={"library_id": first["id"]}).status_code == 409
    assert client.get(foreign).status_code == 404
    assert client.get(foreign + "/search", params={"q": "selection"}).status_code == 404
    assert client.get(paths[0]).json()["library"]["id"] == first["id"]
    assert client.get(paths[0] + "/search", params={"q": "selection"}).json()["events"] == []
    page = client.get(selected + "/search", params={"q": "selection"})
    assert page.status_code == 200, page.text
    hit = page.json()["events"][0]
    assert hit["event_id"] == receipt["event_id"]
    assert hit["matches"][0]["records_path"].startswith(selected + "/")
    assert client.get(hit["matches"][0]["records_path"]).status_code == 200
    assert client.get(paths[0] + f"/events/{hit['event_id']}").status_code == 404


def test_bound_archive_is_always_enabled_and_uses_the_binding_instead_of_the_prompt_selection(client, db_session, tmp_path, monkeypatch):
    monkeypatch.setenv("MEMORYHUB_EVENT_VECTOR_SEARCH", "1")
    session = "session-" + str(uuid4())
    path = f"/session-library-bindings/{session}"
    binding = client.put(path, json={"workspace_root": str(tmp_path), "new_library_name": "New Project"}).json()
    owner = binding["library"]
    assert owner["capture_enabled"] is True
    assert client.get(f"/libraries/{owner['id']}").json()["capture_enabled"] is False
    other = client.post("/libraries", json={"name": "Search-only alternate"}).json()
    options = client.get(path + "/options").json()
    assert options["locked"] is False
    assert {row["id"] for row in options["libraries"]} == {owner["id"], other["id"]}
    request_id = str(uuid4())
    assert client.put(path + f"/prompts/{request_id}", json={"library_id": other["id"]}).status_code == 200
    stream = path + "/archive"
    assert client.get(stream).json()["last_end_seq"] == -1
    payload = {"project_revision": owner["updated_at"], "expected_previous_end_seq": -1,
        "expected_current_event_id": None, "expected_event_updated_at": None,
        "source_header": {"id": session, "cwd": str(tmp_path), "version": 4},
        "events": [
            {"type": "turn/start", "seq": 0, "time": 1700000000000, "data": {"turn": 1}},
            {"type": "user/message", "seq": 1, "time": 1700000000001, "data": {
                "source": {"kind": "user", "rpcId": request_id}, "content": [{"type": "text", "text": "bound archived clue"}]}},
            {"type": "turn/end", "seq": 2, "time": 1700000000002, "data": {"turn": 1, "reason": {"kind": "completed"}}},
        ], "analysis": {"action": "start", "title": "Bound event", "reason": "Fixture", "event_type": "work",
                         "summary": deepcopy(SUMMARY), "retrieval": {"keywords": ["bound archived clue"]}}}
    stale = {**payload, "project_revision": "2020-01-01T00:00:00Z"}
    assert client.post(stream + "/turns", json=stale).status_code == 409
    wrong = deepcopy(payload)
    wrong["source_header"]["cwd"] = str(tmp_path.parent)
    assert client.post(stream + "/turns", json=wrong).status_code == 409
    receipt = client.post(stream + "/turns", json=payload)
    assert receipt.status_code == 200, receipt.text
    event_id = receipt.json()["event_id"]
    assert receipt.json()["project_id"] == owner["id"]
    options = client.get(path + "/options").json()
    assert options["locked"] is True and options["libraries"] == []
    assert client.put(path, json={"workspace_root": str(tmp_path), "expected_library_id": owner["id"],
                                  "library_id": other["id"]}).status_code == 409
    assert client.post(stream + "/turns", json=payload).json() == receipt.json()
    assert client.get(stream + "/turns/2").json() == receipt.json()
    assert client.post(stream + "/close", json={"expected_current_event_id": event_id}).json()["phase"] == "sealed"
    assert client.post(stream + "/close", json={"expected_current_event_id": event_id}).status_code == 200
    assert len(list(db_session.scalars(select(EventVectorJob).where(EventVectorJob.event_id == event_id)))) == 1
    assert client.get(stream).json()["last_end_seq"] == 2
    assert len(client.get(path + f"/events/{event_id}/records").json()) == 3
    assert client.get(path + "/search", params={"q": "bound archived clue"}).json()["events"][0]["event_id"] == event_id
    assert client.get(path + f"/prompts/{request_id}/events/{event_id}").status_code == 404


def test_bound_summary_recall_preserves_turn_hits_and_refuses_foreign_or_released_candidates(client, db_session, tmp_path, monkeypatch):
    from app.services import library_event_search

    owner, foreign = [project(client, tmp_path, name) for name in ("main", "foreign")]
    ids = []
    for position, (library, text) in enumerate(((owner, "isolate shared requests"), (owner, "original recovery code"),
                                                (owner, "irrelevant far result"), (foreign, "foreign clue"))):
        _, receipt = turn(client, library, text=text, start=position * 3, action="start", session=f"fixture-{position}")
        close(client, library, receipt, session=f"fixture-{position}")
        ids.append(receipt["event_id"])
    row = db_session.get(Project, owner["id"])
    row.library_kind, row.root_path = "custom", None
    db_session.commit()
    base = f"/session-library-bindings/{uuid4()}"
    assert client.put(base, json={"workspace_root": str(tmp_path), "library_id": owner["id"]}).status_code == 200
    monkeypatch.setenv("MEMORYHUB_EVENT_VECTOR_SEARCH", "1")
    monkeypatch.setattr(app.state, "vector_index", object(), raising=False)
    monkeypatch.setattr(app.state, "vector_query_encoder", SimpleNamespace(space=None, embed_query=lambda _: [1]), raising=False)
    calls = []

    def candidates(_sessions, _index, library, _space, _query, *, limit):
        calls.append(library)
        return [VectorCandidate(UUID(event), distance) for event, distance in ((ids[3], 0.05), (ids[2], 0.8), (ids[1], 0.2))]

    monkeypatch.setattr(library_event_search, "select_vector_candidates", candidates)
    query = {"q": "isolate shared requests", "limit": 1}
    first = client.get(base + "/search", params=query).json()
    assert first["total"] == 2 and first["events"][0]["event_id"] == ids[0]
    assert first["events"][0]["matches"]
    second = client.get(base + "/search", params={**query, "offset": 1}).json()["events"][0]
    assert second["event_id"] == ids[1] and second["matched_fields"] == ["semantic"] and second["matches"] == []
    assert client.get(base + f"/events/{ids[1]}/records").status_code == 200
    path = f"/libraries/{owner['id']}/events/{ids[1]}"
    updated_at = client.get(path).json()["updated_at"]
    assert client.post(path + "/release", params={"expected_updated_at": updated_at}).status_code == 200
    assert client.get(base + "/search", params=query).json()["total"] == 1
    assert client.get(base + "/search", params={"q": "CACHE_ERROR_CODE"}).json()["events"] == []
    assert calls == [UUID(owner["id"])] * 3


def test_bound_archive_cannot_replay_a_foreign_legacy_receipt_or_its_tombstone(client, tmp_path):
    owner = project(client, tmp_path, "legacy")
    session = str(uuid4())
    payload, receipt = turn(client, owner, session=session)
    path = f"/session-library-bindings/{session}"
    target = client.put(path, json={"workspace_root": owner["root_path"], "new_library_name": "New target"}).json()["library"]
    payload["project_revision"] = target["updated_at"]
    assert client.post(path + "/archive/turns", json=payload).status_code == 409
    original = f"/projects/{owner['id']}/events/{receipt['event_id']}"
    assert client.delete(original).status_code == 204
    assert client.post(path + "/archive/turns", json=payload).status_code == 409
    assert client.get(path + "/archive").json()["last_end_seq"] == -1


def test_chat_intent_scopes_recall_and_routes_consecutive_archive_episodes(client, db_session, tmp_path):
    chat = Project(name="Chat", library_kind="chat")
    db_session.add(chat)
    db_session.commit()
    session = str(uuid4())
    path = f"/session-library-bindings/{session}"
    bound = client.put(path, json={"workspace_root": str(tmp_path), "new_library_name": "Bound"}).json()["library"]
    archive = path + "/archive"
    request_ids = [str(uuid4()) for _ in range(4)]
    receipt = None
    for index, (intent, request_id) in enumerate(zip(("project", "chat", "project", "chat"), request_ids)):
        decision = path + f"/intents/{request_id}"
        assert client.get(decision).status_code == 404
        assert client.put(decision, json={"intent": intent}).json()["intent"] == intent
        assert client.put(decision, json={"intent": "uncertain"}).json()["intent"] == intent
        expected = chat.id if intent == "chat" else bound["id"]
        plan = client.post(archive + "/plan", json={"request_id": request_id}).json()
        assert plan["project_id"] == expected
        assert plan["last_end_seq"] == (receipt["end_seq"] if receipt else -1)
        assert plan["current_event"] is None
        seq = index * 4
        raw = [
            {"type": "turn/start", "data": {"turn": index + 1}},
            {"type": "user/message", "data": {"source": {"kind": "user", "rpcId": request_id},
                "content": [{"type": "text", "text": "shared archive clue"}]}},
            {"type": "turn/end", "data": {"turn": index + 1}},
        ]
        payload = {"project_revision": bound["updated_at"], "expected_previous_end_seq": plan["last_end_seq"],
                   "expected_archive_library_id": expected, "expected_current_event_id": None,
                   "expected_event_updated_at": None, "source_header": {"id": session, "cwd": str(tmp_path), "version": 4},
                   "events": [dict(row, seq=seq + offset, time=1700000000000 + seq + offset) for offset, row in enumerate(raw)],
                   "analysis": {"action": "start", "reason": "fixture", "title": f"Episode {index}",
                                "event_type": "chat" if intent == "chat" else "debug", "summary": deepcopy(SUMMARY)}}
        forged = {**payload, "expected_archive_library_id": str(uuid4())}
        assert client.post(archive + "/turns", json=forged).status_code == 409
        if index == 1:
            # A stale planner that saw one human cannot send a coalesced steer to Chat.
            mixed = deepcopy(payload)
            mixed["events"].insert(-1, deepcopy(mixed["events"][1]))
            mixed["events"][-2]["seq"] += 1
            mixed["events"][-1]["seq"] += 1
            assert client.post(archive + "/turns", json=mixed).status_code == 409
        result = client.post(archive + "/turns", json=payload)
        assert result.status_code == 200, result.text
        receipt = result.json()
        assert receipt["project_id"] == expected
        assert client.post(archive + "/turns", json=payload).json() == receipt
        assert client.get(archive + f"/turns/{receipt['end_seq']}").json() == receipt
    assert client.post(archive + "/close", json={"expected_current_event_id": receipt["event_id"]}).status_code == 200
    params = {"q": "shared archive clue"}
    assert [hit["title"] for hit in client.get(path + "/search", params=params).json()["events"]] == ["Episode 2", "Episode 0"]
    chat_path = path + f"/chat/{request_ids[1]}"
    chat_hits = client.get(chat_path + "/search", params=params).json()["events"]
    assert [hit["title"] for hit in chat_hits] == ["Episode 3", "Episode 1"]
    assert client.get(chat_hits[0]["matches"][0]["records_path"]).status_code == 200
    assert client.get(path + f"/events/{receipt['event_id']}").status_code == 404
    assert client.get(path + f"/chat/{request_ids[0]}/search", params=params).status_code == 404
    assert client.get(f"/libraries/{chat.id}").json()["capture_enabled"] is False

    # The human manager can review released Chat events without exposing them to the Agent.
    base = f"/libraries/{chat.id}"
    event_id = receipt["event_id"]
    event_path = base + f"/events/{event_id}"
    assert [item["title"] for item in client.get(base + "/timeline", params=params).json()["events"]] == ["Episode 3", "Episode 1"]
    project_path = f"/libraries/{bound['id']}/events/{event_id}"
    event = client.get(event_path).json()
    version = {"expected_updated_at": event["updated_at"]}
    assert client.get(project_path).status_code == 404
    assert client.get(project_path + "/source-page").status_code == 404
    assert client.patch(project_path, params=version, json={"retained": True}).status_code == 404
    assert client.delete(project_path, params=version).status_code == 404
    assert client.patch(event_path, json={"retained": True}).status_code == 422
    edited = client.patch(event_path, params=version, json={"retained": True, "tags": ["电影"]}).json()
    assert edited["summary"] == event["summary"]
    assert edited["tags"] == ["电影"] and edited["retained"] is True
    assert client.post(event_path + "/release", params=version).status_code == 409
    released = client.post(event_path + "/release", params={"expected_updated_at": edited["updated_at"]}).json()
    assert released["status"] == "released"
    assert client.get(chat_path + f"/events/{event_id}").status_code == 404
    assert client.get(event_path + "/source-page").json()["records"][0]["text"] == "shared archive clue"
    restored = client.post(event_path + "/reactivate", params={"expected_updated_at": released["updated_at"]}).json()
    assert restored["status"] == "active"
    correct = event_path + "/archive-destination"
    assert client.get(correct).json()["id"] == bound["id"]
    assert client.post(correct, json={"library_id": str(uuid4()), "expected_updated_at": restored["updated_at"]}).status_code == 409
    assert client.post(correct, json={"library_id": bound["id"], "expected_updated_at": released["updated_at"]}).status_code == 409
    moved = client.post(correct, json={"library_id": bound["id"], "expected_updated_at": restored["updated_at"]})
    assert moved.status_code == 200, moved.text
    moved_event = moved.json()
    assert moved_event["id"] == event_id and moved_event["project_id"] == bound["id"]
    for key in ("summary", "created_at", "sealed_at", "tags", "retained"):
        assert moved_event[key] == restored[key]
    assert client.get(event_path).status_code == 404
    assert client.get(chat_path + f"/events/{event_id}").status_code == 404
    assert client.get(project_path + "/source-page").json()["records"][0]["text"] == "shared archive clue"
    assert event_id in [hit["event_id"] for hit in client.get(path + "/search", params=params).json()["events"]]
    assert event_id not in [hit["event_id"] for hit in client.get(chat_path + "/search", params=params).json()["events"]]
    assert client.get(archive).json()["last_end_seq"] == receipt["end_seq"]
    assert client.get(archive + f"/turns/{receipt['end_seq']}").json()["project_id"] == bound["id"]
    assert client.post(archive + "/turns", json=payload).json()["project_id"] == bound["id"]
    back = client.post(project_path + "/archive-destination", json={"library_id": chat.id,
                       "expected_updated_at": moved_event["updated_at"]})
    assert back.status_code == 200, back.text
    assert client.delete(event_path, params={"expected_updated_at": back.json()["updated_at"]}).status_code == 204
    assert client.get(archive + f"/turns/{receipt['end_seq']}").json()["status"] == "deleted"
    assert client.post(archive + "/turns", json=payload).status_code == 410

    # A correction changes ownership, while the next real turn still starts from the native cursor.
    followup_id = str(uuid4())
    plan = client.post(archive + "/plan", json={"request_id": followup_id}).json()
    assert plan["project_id"] == bound["id"] and plan["last_end_seq"] == receipt["end_seq"]
    followup = deepcopy(payload)
    for row in followup["events"]:
        row["seq"] += 4
        row["time"] += 4
    followup["events"][0]["data"]["turn"] += 1
    followup["events"][1]["data"]["source"]["rpcId"] = followup_id
    followup["events"][-1]["data"]["turn"] += 1
    followup["expected_archive_library_id"] = bound["id"]
    followup["expected_previous_end_seq"] = plan["last_end_seq"]
    followup["analysis"]["event_type"] = "work"
    accepted = client.post(archive + "/turns", json=followup)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["event_id"] != event_id


def test_archive_correction_protects_open_events_history_dependencies_and_vector_cleanup(client, db_session, tmp_path):
    chat = Project(name="Chat", library_kind="chat")
    db_session.add(chat)
    db_session.commit()
    owner = project(client, tmp_path)
    session = str(uuid4())
    path = f"/session-library-bindings/{session}"
    assert client.put(path, json={"workspace_root": owner["root_path"], "library_id": owner["id"]}).status_code == 200
    _, receipt = turn(client, owner, session=session)
    event_id = receipt["event_id"]
    project_path = f"/libraries/{owner['id']}/events/{event_id}/archive-destination"
    chat_path = f"/libraries/{chat.id}/events/{event_id}/archive-destination"
    assert client.get(project_path).status_code == 409
    event = close(client, owner, receipt, session)
    job = db_session.scalar(select(EventVectorJob).where(EventVectorJob.event_id == event_id))
    job.model_key, job.dimensions = "fixture", 2
    operation = ContextOperation(id=str(uuid4()), project_id=owner["id"], session_id=session, candidate_event_id=event_id,
                                 evidence_sha256="0" * 64, evidence_body="{}")
    db_session.add(operation)
    db_session.flush()
    reference = OperationEventRef(project_id=owner["id"], operation_id=operation.id, event_id=event_id)
    db_session.add(reference)
    db_session.commit()
    command = {"library_id": chat.id, "expected_updated_at": event["updated_at"]}
    assert client.post(project_path, json=command).status_code == 409
    db_session.delete(reference)
    db_session.commit()
    moved = client.post(project_path, json=command)
    assert moved.status_code == 200, moved.text
    key = (owner["id"], event_id, "fixture", 2)
    assert db_session.get(EventVectorCleanupTask, key) is not None
    assert db_session.scalar(select(EventVectorJob.id).where(EventVectorJob.event_id == event_id)) is None
    command = {"library_id": owner["id"], "expected_updated_at": moved.json()["updated_at"]}
    assert client.post(chat_path, json=command).status_code == 409
    db_session.delete(db_session.get(EventVectorCleanupTask, key))
    db_session.commit()
    assert client.post(chat_path, json=command).status_code == 200
    job = db_session.scalar(select(EventVectorJob).where(EventVectorJob.event_id == event_id))
    assert job.project_id == owner["id"] and job.state == "pending" and job.model_key is None
