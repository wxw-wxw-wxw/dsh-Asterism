from uuid import uuid4

from tests.test_chat_event_moves import chat_event


def test_progress_follows_chat_then_project_and_rejects_old_confirmation(client, db_session, tmp_path, monkeypatch):
    monkeypatch.setenv("MEMORYHUB_EVENT_VECTOR_SEARCH", "1")
    binding, owner, chat, event_id, turn = chat_event(client, db_session, tmp_path)
    archive = binding + "/archive"
    path = f"/libraries/{chat}/events/{event_id}/archive-progress"
    progress = client.get(archive + "/progress").json()
    assert progress == client.get(path).json()
    assert progress["library_id"] == chat and progress["bound_library_id"] == owner["id"]
    assert progress["last_end_seq"] == 2 and progress["written_at"].endswith("Z")
    assert progress["can_close"] and progress["phase"] == "open"
    assert "summary" not in progress and "working_summary" not in progress
    assert client.get(f"/libraries/{owner['id']}/events/{event_id}/archive-progress").status_code == 404
    command = {"expected_current_event_id": event_id, "expected_updated_at": progress["updated_at"]}
    assert client.post(archive + "/close", json=command).json()["phase"] == "sealed"
    assert client.post(archive + "/close", json=command).status_code == 200
    assert client.get(path).json()["vector"] == "not_registered"
    assert client.get(archive + "/progress").json()["phase"] == "sealed"
    turn["expected_previous_end_seq"] = 2
    turn["expected_archive_library_id"] = owner["id"]
    turn["events"][1]["data"]["source"]["rpcId"] = str(uuid4())
    for row in turn["events"]:
        row["seq"] += 3
        row["time"] += 3
    for row in (turn["events"][0], turn["events"][-1]):
        row["data"]["turn"] = 2
    new_id = client.post(archive + "/turns", json=turn).json()["event_id"]
    assert new_id != event_id
    assert client.get(path).json()["event_id"] == event_id
    current = client.get(archive + "/progress").json()
    assert current["event_id"] == new_id and current["last_end_seq"] == 5
    assert current["library_id"] == owner["id"] and current["can_close"]
    command["expected_current_event_id"] = new_id
    command["expected_updated_at"] = "2000-01-01T00:00:00Z"
    assert client.post(archive + "/close", json=command).status_code == 409
    assert client.get(archive + "/progress").json() == current
    command["expected_updated_at"] = current["updated_at"]
    assert client.post(archive + "/close", json=command).status_code == 200
    assert client.get(archive + "/progress").json()["vector"] == "pending"
    monkeypatch.setenv("MEMORYHUB_EVENT_VECTOR_SEARCH", "0")
    matches = client.get(binding + "/search", params={"q": "alpha migration marker"}).json()["events"]
    assert [e["event_id"] for e in matches] == [new_id]


def test_progress_excludes_moved_receipt_in_unbound_library(client, db_session, tmp_path):
    binding, _, chat, event_id, _ = chat_event(client, db_session, tmp_path)
    library = client.post("/libraries", json={"name": "Other", "kind": "custom"}).json()["id"]
    path = f"/libraries/{chat}/events/{event_id}"
    command = {"seal_current": True, "expected_updated_at": client.get(path).json()["updated_at"], "library_id": library}
    assert client.post(path + "/archive-destination", json=command).status_code == 200
    row = client.get(binding + "/archive/progress").json()
    assert row["event_id"] is None and row["title"] is None and not row["can_close"]
    assert row["library_id"] is None and row["written_at"] is None
