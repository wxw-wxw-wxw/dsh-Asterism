from copy import deepcopy
import sqlite3

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session

from app.models.engineering import EngineeringEvent
from app.models.event_stream import EventStream, TurnReceipt
from app.repositories.engineering import EngineeringRepository
from app.database import configure_sqlite_foreign_keys
from app.services.engineering import EngineeringService
from app.services.turns import TurnService
from tests.test_engineering import SUMMARY, project


def root(owner, session="session-fixture"):
    return f"/projects/{owner['id']}/streams/{session}"


def request(client, owner, *, session="session-fixture", start=0, action="start", title="Debug", kind="debug"):
    state = client.get(root(owner, session)).json()
    current = state["current_event"]
    return {
        "project_revision": client.get(f"/projects/{owner['id']}").json()["updated_at"],
        "expected_previous_end_seq": state["last_end_seq"],
        "expected_current_event_id": current["id"] if current else None,
        "expected_event_updated_at": current["updated_at"] if current else None,
        "source_header": {"id": session, "cwd": owner["root_path"], "version": 4},
        "events": [
            {"type": "turn/start", "seq": start, "time": 1700000000000 + start, "data": {"turn": start + 1}},
            {"type": "user/message", "seq": start + 1, "time": 1700000000001 + start,
             "data": {"role": "user", "source": {"kind": "user"}, "content": [{"type": "text", "text": title}]}},
            {"type": "turn/end", "seq": start + 2, "time": 1700000000002 + start,
             "data": {"turn": start + 1, "reason": {"kind": "completed"}}},
        ],
        "analysis": {"action": action, "reason": "fixture", "title": title, "event_type": kind, "summary": deepcopy(SUMMARY)},
    }


def apply(client, owner, payload, session="session-fixture"):
    response = client.post(root(owner, session) + "/turns", json=payload)
    assert response.status_code == 200, response.text
    return response.json()


def test_four_episodes_and_restart_state_keep_last_open(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    receipts = []
    for start, action, title, kind in [(0, "start", "Debug1", "debug"), (3, "switch", "Chat2", "chat"),
                                       (6, "switch", "Debug3", "debug"), (9, "switch", "Work4", "work")]:
        receipts.append(apply(client, owner, request(client, owner, start=start, action=action, title=title, kind=kind)))
    rows = client.get(f"/projects/{owner['id']}/events").json()
    assert [row["title"] for row in rows] == ["Debug1", "Chat2", "Debug3", "Work4"]
    assert [row["phase"] for row in rows] == ["sealed", "sealed", "sealed", "open"]
    assert rows[0]["summary"]["outcome"] == "incomplete"
    assert rows[-1]["summary"] is None
    db_session.expire_all()
    state = client.get(root(owner)).json()
    assert state["last_end_seq"] == 11
    assert state["current_event"]["id"] == receipts[-1]["event_id"]
    assert state["current_event"]["phase"] == "open"


def test_continue_and_exact_retry_do_not_duplicate_or_overwrite_metadata(client, tmp_path):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    receipt = apply(client, owner, payload)
    url = f"/projects/{owner['id']}/events/{receipt['event_id']}"
    assert client.patch(url, json={"tags": ["keep"], "retained": True}).status_code == 200
    again = request(client, owner, start=3, action="continue")
    continued = apply(client, owner, again)
    assert continued["event_id"] == receipt["event_id"]
    assert apply(client, owner, payload) == receipt
    assert apply(client, owner, again) == continued
    row = client.get(url).json()
    assert row["retained"] is True and row["tags"] == ["keep"]
    assert row["occurred_start_at"] != row["occurred_end_at"]
    assert len(client.get(url + "/records").json()) == 6
    changed = deepcopy(again)
    changed["analysis"]["summary"]["goal"] = "Overwrite"
    assert client.post(root(owner) + "/turns", json=changed).status_code == 409


def test_switch_rollback_keeps_old_event_open_on_invalid_project_source(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    receipt = apply(client, owner, request(client, owner))
    before = client.get(root(owner)).json()
    payload = request(client, owner, start=3, action="switch", title="Chat", kind="chat")
    payload["source_header"]["cwd"] = str(tmp_path)
    assert client.post(root(owner) + "/turns", json=payload).status_code == 409
    assert client.get(root(owner)).json() == before
    assert client.get(f"/projects/{owner['id']}/events/{receipt['event_id']}").json()["phase"] == "open"
    assert db_session.scalar(select(func.count()).select_from(EngineeringEvent)) == 1
    assert db_session.scalar(select(func.count()).select_from(TurnReceipt)) == 1


def test_sessions_and_projects_remain_isolated(client, tmp_path):
    owner = project(client, tmp_path)
    other = project(client, tmp_path, "other")
    first = apply(client, owner, request(client, owner))
    second = apply(client, owner, request(client, owner, session="session-b"), "session-b")
    assert first["event_id"] != second["event_id"]
    assert client.get(root(other) + "/turns/2").status_code == 404
    assert client.get(root(other)).json()["current_event"] is None
    wrong = request(client, owner, start=3, action="continue")
    assert client.post(root(other) + "/turns", json=wrong).status_code == 409
    assert client.get(f"/projects/{other['id']}/events").json() == []


def test_delete_tombstone_prevents_replay_without_retaining_body(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    receipt = apply(client, owner, payload)
    url = f"/projects/{owner['id']}/events/{receipt['event_id']}"
    assert client.delete(url).status_code == 204
    assert client.get(root(owner)).json()["current_event"] is None
    saved = client.get(root(owner) + "/turns/2").json()
    assert saved["status"] == "deleted" and saved["event_id"] is None
    assert client.post(root(owner) + "/turns", json=payload).status_code == 410
    assert client.get(f"/projects/{owner['id']}/events?status=all").json() == []
    tombstone = db_session.get(TurnReceipt, (owner["id"], "session-fixture", 2))
    assert not any("summary" in key or "body" in key for key in tombstone.__table__.columns.keys())
    next_receipt = apply(client, owner, request(client, owner, start=3, title="New"))
    assert next_receipt["event_id"] != receipt["event_id"]


def test_delete_old_sealed_event_does_not_invalidate_new_turn_receipt(client, tmp_path):
    owner = project(client, tmp_path)
    first = apply(client, owner, request(client, owner))
    second_payload = request(client, owner, start=3, action="switch", title="Chat", kind="chat")
    second = apply(client, owner, second_payload)
    assert client.delete(f"/projects/{owner['id']}/events/{first['event_id']}").status_code == 204
    retry = apply(client, owner, second_payload)
    assert retry["status"] == "accepted" and retry["event_id"] == second["event_id"]
    assert retry["sealed_event_id"] is None


def test_manual_close_uses_stored_summary_is_retryable_and_needs_no_capture_permission(client, tmp_path):
    owner = project(client, tmp_path)
    receipt = apply(client, owner, request(client, owner))
    client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False})
    payload = {"expected_current_event_id": receipt["event_id"]}
    response = client.post(root(owner) + "/close", json=payload)
    assert response.status_code == 200, response.text
    assert response.json()["summary"] == SUMMARY
    assert client.post(root(owner) + "/close", json=payload).json() == response.json()
    assert client.get(root(owner)).json()["current_event"] is None
    assert client.post(root(owner, "other") + "/close", json=payload).status_code == 404


def test_reactivating_released_open_event_leaves_stream_detached(client, tmp_path):
    owner = project(client, tmp_path)
    receipt = apply(client, owner, request(client, owner))
    stream = root(owner)
    original = client.get(stream).json()["current_event"]
    assert original["id"] == receipt["event_id"]
    path = f"/projects/{owner['id']}/events/{original['id']}"

    released = client.post(path + "/release", params={"expected_updated_at": original["updated_at"]})
    assert released.status_code == 200
    state = client.get(stream).json()
    assert state["current_event"] is None
    assert state["last_end_seq"] == 2
    restored = client.post(path + "/reactivate", params={"expected_updated_at": released.json()["updated_at"]})
    assert restored.status_code == 200
    assert (restored.json()["status"], restored.json()["phase"]) == ("active", "open")
    assert client.get(stream).json() == state


@pytest.mark.parametrize("operation", ["release", "seal", "delete", "edit"])
def test_user_changes_reject_stale_analysis(client, tmp_path, operation):
    owner = project(client, tmp_path)
    receipt = apply(client, owner, request(client, owner))
    stale = request(client, owner, start=3, action="continue")
    url = f"/projects/{owner['id']}/events/{receipt['event_id']}"
    if operation == "release":
        client.post(url + "/release")
    elif operation == "seal":
        client.post(url + "/seal", json={"summary": SUMMARY, "expected_record_count": 3})
    elif operation == "delete":
        client.delete(url)
    else:
        client.patch(url, json={"event_type": "review"})
    assert client.post(root(owner) + "/turns", json=stale).status_code == 409


def test_project_disable_rejects_new_but_accepts_existing_receipt(client, tmp_path):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    receipt = apply(client, owner, payload)
    stale = request(client, owner, start=3, action="continue")
    client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False})
    assert client.post(root(owner) + "/turns", json=stale).status_code == 409
    assert apply(client, owner, payload) == receipt


@pytest.mark.parametrize("change", ["partial", "gap", "nested", "wrong-turn", "bad-action"])
def test_invalid_turns_do_not_write(client, tmp_path, change):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    if change == "partial":
        payload["events"].pop()
    elif change == "gap":
        payload["events"][1]["seq"] = 99
    elif change == "nested":
        payload["events"][1]["type"] = "turn/start"
    elif change == "wrong-turn":
        payload["events"][-1]["data"]["turn"] = 99
    else:
        payload["analysis"]["action"] = "continue"
    assert client.post(root(owner) + "/turns", json=payload).status_code in (409, 422)
    assert client.get(f"/projects/{owner['id']}/events").json() == []


def test_caught_inner_failure_still_rolls_back_entire_command(db_session):
    repo = EngineeringRepository(db_session)
    with pytest.raises(RuntimeError):
        with repo.write():
            try:
                with repo.write():
                    raise ValueError("Simulated inner failure")
            except ValueError:
                pass
    assert db_session.scalar(select(func.count()).select_from(EventStream)) == 0


def test_stream_and_receipt_survive_a_real_file_database_reopen(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    receipt = apply(client, owner, request(client, owner))
    database_path = tmp_path / "reopened.sqlite3"
    with sqlite3.connect(database_path) as destination:
        db_session.connection().connection.driver_connection.backup(destination)
    engine = create_engine(f"sqlite:///{database_path}")
    configure_sqlite_foreign_keys(engine)
    try:
        with Session(engine) as restored:
            service = TurnService(EngineeringService(EngineeringRepository(restored)))
            state = service.state(owner["id"], "session-fixture")
            assert state.current_event.id == receipt["event_id"]
            assert state.current_event.phase == "open"
            assert state.last_end_seq == 2
            assert service.receipt(owner["id"], "session-fixture", 2).event_id == receipt["event_id"]
    finally:
        engine.dispose()
