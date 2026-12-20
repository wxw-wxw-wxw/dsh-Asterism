from copy import deepcopy
from uuid import uuid4

import pytest

from app.models.engineering import Project
from app.models.event_vector_job import EventVectorCleanupTask
from app.repositories.engineering import EngineeringRepository
from app.services.engineering import EngineeringConflictError
from tests.test_engineering import SUMMARY, project


def chat_event(client, db, root):
    chat = Project(name="Chat", library_kind="chat")
    db.add(chat)
    db.commit()
    session = "session-" + str(uuid4())
    binding = f"/session-library-bindings/{session}"
    owner = client.put(binding, json={"workspace_root": str(root), "new_library_name": "Bound"}).json()["library"]
    request = str(uuid4())
    assert client.put(binding + "/intents/" + request, json={"intent": "chat"}).status_code == 200
    raw = [
        {"type": "turn/start", "data": {"turn": 1}},
        {"type": "user/message", "data": {"source": {"kind": "user", "rpcId": request},
            "content": [{"type": "text", "text": "alpha migration marker"}]}},
        {"type": "turn/end", "data": {"turn": 1}},
    ]
    payload = {"project_revision": owner["updated_at"], "expected_previous_end_seq": -1,
               "expected_archive_library_id": chat.id, "expected_current_event_id": None,
               "expected_event_updated_at": None, "source_header": {"id": session, "cwd": str(root), "version": 4},
               "events": [dict(row, seq=i, time=1700000000000+i) for i, row in enumerate(raw)],
               "analysis": {"action": "start", "reason": "fixture", "title": "debug", "event_type": "chat",
                            "summary": deepcopy(SUMMARY)}}
    result = client.post(binding + "/archive/turns", json=payload)
    assert result.status_code == 200, result.text
    event_id = result.json()["event_id"]
    return binding, owner, chat.id, event_id, payload


@pytest.mark.parametrize("open_chat", [False, True])
@pytest.mark.parametrize("custom", [False, True])
def test_chat_move_to_unbound_library_keeps_source_and_session_isolation(client, db_session, tmp_path, open_chat, custom):
    binding, owner, chat, event_id, payload = chat_event(client, db_session, tmp_path)
    other = project(client, tmp_path, "Notes")
    custom_library = client.post("/libraries", json={"name": "Notes", "kind": "custom"}).json()
    destination = custom_library if custom else other
    target = destination["id"]
    event_path = f"/libraries/{chat}/events/{event_id}"
    command = event_path + "/archive-destination"
    archive = binding + "/archive"
    if not open_chat:
        assert client.post(archive + "/close", json={"expected_current_event_id": event_id}).status_code == 200
    event = client.get(event_path).json()
    preview = client.get(command + "s")
    assert preview.status_code == 200, preview.text
    choices = preview.json()["destinations"]
    assert choices[0]["preferred"] and choices[0]["id"] == owner["id"]
    assert {item["id"] for item in choices} == {owner["id"], other["id"], custom_library["id"]}
    assert all(set(item) == {"id", "name", "kind", "preferred"} for item in choices)
    assert client.get(event_path).json() == event
    body = {"library_id": target, "expected_updated_at": event["updated_at"], "seal_current": open_chat}
    assert client.post(command, json={**body, "seal_current": not open_chat}).status_code == 409
    assert client.post(command, json={**body, "library_id": chat}).status_code == 409
    assert client.post(command, json={**body, "library_id": str(uuid4())}).status_code == 409
    assert client.post(command, json={**body, "expected_updated_at": "2020-01-01T00:00:00Z"}).status_code == 409
    assert client.get(event_path).json() == event
    moved = client.post(command, json=body)
    assert moved.status_code == 200, moved.text
    saved = moved.json()
    assert saved["id"] == event_id and saved["project_id"] == target and saved["phase"] == "sealed"
    assert saved["event_type"] == "chat" and saved["summary"]
    if not open_chat:
        assert saved["summary"] == event["summary"]
    assert client.post(command, json=body).status_code == 404
    target_path = f"/libraries/{target}/events/{event_id}"
    assert client.get(event_path + "/source-page").status_code == 404
    assert client.get(target_path + "/source-page").json()["records"][0]["text"] == "alpha migration marker"
    assert client.get(binding).json()["library"]["id"] == owner["id"]
    assert client.get(binding + "/events/" + event_id).status_code == 404
    assert client.get(archive).json()["last_end_seq"] == 2
    assert client.get(f"/libraries/{target}/overview").json()["turn_count"] == 1
    assert client.get(f"/libraries/{chat}/overview").json()["turn_count"] == 0
    params = {"q": "alpha migration marker"}
    assert client.get(f"/libraries/{chat}/timeline", params=params).json()["events"] == []
    assert client.get(f"/libraries/{target}/timeline", params=params).json()["events"][0]["id"] == event_id
    # A move must not grant the source session read access to the other library.
    assert client.get(binding + "/search", params=params).json()["events"] == []
    prompt = binding + "/prompts/" + str(uuid4())
    assert client.put(prompt, json={"library_id": target}).status_code == 200
    hits = client.get(prompt + "/search", params=params).json()["events"]
    assert [item["event_id"] for item in hits] == [event_id]
    assert client.get(hits[0]["matches"][0]["records_path"]).status_code == 200
    assert client.post(archive + "/turns", json=payload).status_code == 409
    # A future ordinary turn still starts in the original binding.
    next_turn = deepcopy(payload)
    next_turn["expected_previous_end_seq"] = 2
    next_turn["expected_archive_library_id"] = owner["id"]
    next_turn["events"][1]["data"]["source"]["rpcId"] = str(uuid4())
    for row in next_turn["events"]:
        row["seq"] += 4
        row["time"] += 4
    for row in (next_turn["events"][0], next_turn["events"][-1]):
        row["data"]["turn"] = 2
    assert client.post(archive + "/turns", json=next_turn).json()["project_id"] == owner["id"]
    # The reverse action is deliberately limited to Chat.
    back = target_path + "/archive-destination"
    assert [item["id"] for item in client.get(back + "s").json()["destinations"]] == [chat]
    assert client.post(back, json={"library_id": owner["id"], "expected_updated_at": saved["updated_at"]}).status_code == 409
    assert client.post(back, json={"library_id": chat, "expected_updated_at": saved["updated_at"]}).status_code == 200


def test_failure_after_moving_records_rolls_back_seal_and_stream(client, db_session, tmp_path, monkeypatch):
    binding, owner, chat, event_id, _ = chat_event(client, db_session, tmp_path)
    path = f"/libraries/{chat}/events/{event_id}"
    before = client.get(path).json()
    move = EngineeringRepository.move_sealed_archive
    executed = []

    def fail_after_move(repo, event, destination, updated_at):
        move(repo, event, destination, updated_at)
        executed.append((event.project_id, event.phase))
        raise EngineeringConflictError("Simulated failure after SQLite update")

    monkeypatch.setattr(EngineeringRepository, "move_sealed_archive", fail_after_move)
    response = client.post(path + "/archive-destination", json={"library_id": owner["id"],
        "seal_current": True, "expected_updated_at": before["updated_at"]})
    assert response.status_code == 409
    assert executed == [(owner["id"], "sealed")]
    assert client.get(path).json() == before
    assert client.get(path + "/source-page").json()["records"][0]["text"] == "alpha migration marker"
    assert client.get(binding + "/archive/turns/2").json()["project_id"] == chat
    assert client.post(binding + "/archive/close", json={"expected_current_event_id": event_id}).status_code == 200


def test_pending_cleanup_blocks_only_that_destination(client, db_session, tmp_path):
    _, owner, chat, event_id, _ = chat_event(client, db_session, tmp_path)
    other = project(client, tmp_path, "Target")
    command = f"/libraries/{chat}/events/{event_id}/archive-destination"
    db_session.add(EventVectorCleanupTask(project_id=owner["id"], event_id=event_id, model_key="example", dimensions=2))
    db_session.commit()
    choices = client.get(command + "s").json()["destinations"]
    assert [row["id"] for row in choices] == [other["id"]] and not choices[0]["preferred"]
    event = client.get(f"/libraries/{chat}/events/{event_id}").json()
    body = {"library_id": owner["id"], "seal_current": True, "expected_updated_at": event["updated_at"]}
    assert client.post(command, json=body).status_code == 409
    assert client.get(f"/libraries/{chat}/events/{event_id}").json() == event
