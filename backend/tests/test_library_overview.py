"""Library overview aggregates stored facts without exposing bodies or writing."""

from copy import deepcopy
from uuid import uuid4

from sqlalchemy import func, select, text

from app.models.engineering import (
    EngineeringEvent, EventRecord, Project, PromptLibrarySelection, SessionLibraryBinding,
)
from app.models.event_stream import TurnReceipt
from app.models.event_usage import EventUsage
from app.models.memory import utc_now
from tests.test_engineering import SUMMARY


OVERVIEW_KEYS = {
    "library_id", "event_count", "open_count", "sealed_count", "released_count",
    "turn_count", "record_count", "estimated_content_bytes", "session_count",
    "sessions", "next_offset",
}
SESSION_KEYS = {"session_id", "bound", "has_records"}


def make_library(client, name="Synthetic", kind="custom"):
    response = client.post("/libraries", json={"name": name, "kind": kind})
    assert response.status_code == 201, response.text
    return response.json()


def add_event(db_session, library_id, *, phase="open", status="active", summary=None,
              working_summary=None, title="Synthetic title"):
    sealed = phase == "sealed"
    event = EngineeringEvent(
        project_id=library_id, title=title, event_type="debug", phase=phase, status=status,
        summary=summary if sealed else None,
        working_summary=None if sealed else working_summary,
        sealed_at=utc_now() if sealed else None,
        released_at=utc_now() if status == "released" else None,
    )
    db_session.add(event)
    db_session.flush()
    return event


def add_record(db_session, event, session_id, seq, *, body="Synthetic body", header=None):
    record = EventRecord(
        project_id=event.project_id, event_id=event.id, dsh_session_id=session_id, event_seq=seq,
        event_type="user/message",
        source_header=header or {"id": session_id, "cwd": "/synthetic/workspace", "version": 4},
        raw_event={"type": "user/message", "seq": seq,
                   "data": {"content": [{"type": "text", "text": body}]}},
        occurred_at=utc_now(),
    )
    db_session.add(record)
    return record


def add_receipt(db_session, library_id, session_id, end_seq, *, start_seq=None, status="accepted", event_id=None):
    receipt = TurnReceipt(
        project_id=library_id, session_id=session_id, end_seq=end_seq,
        start_seq=end_seq if start_seq is None else start_seq,
        request_hash="0" * 64, event_id=event_id, sealed_event_id=None, status=status,
    )
    db_session.add(receipt)
    return receipt


def bind_session(db_session, session_id, library_id):
    db_session.add(SessionLibraryBinding(session_id=session_id, library_id=library_id,
                                          workspace_root="/synthetic/workspace"))


def stored_content_bytes(db_session, library_id):
    """Measure the UTF-8 text SQLite actually stores; the endpoint must agree in SQL."""
    total = 0
    events = db_session.execute(text(
        "SELECT CAST(summary AS TEXT), CAST(working_summary AS TEXT) "
        "FROM engineering_events WHERE project_id = :library"
    ), {"library": library_id})
    for values in events:
        total += sum(len(value.encode("utf-8")) for value in values if value is not None)
    records = db_session.execute(text(
        "SELECT CAST(raw_event AS TEXT), CAST(source_header AS TEXT) "
        "FROM event_records WHERE project_id = :library"
    ), {"library": library_id})
    for values in records:
        total += sum(len(value.encode("utf-8")) for value in values if value is not None)
    return total


def test_overview_isolates_same_name_libraries_and_chat(client, db_session):
    first = make_library(client, "同名库")
    second = make_library(client, "同名库")
    chat = Project(name="Chat", library_kind="chat")
    db_session.add(chat)
    db_session.commit()

    s1 = "session-00000000-0000-4000-8000-000000000001"
    s2 = "session-00000000-0000-4000-8000-000000000002"
    s3 = "session-00000000-0000-4000-8000-000000000003"
    s4 = "session-00000000-0000-4000-8000-000000000004"
    s5 = "session-00000000-0000-4000-8000-000000000005"

    first_event = add_event(db_session, first["id"], title="FIRST_TITLE_SECRET")
    add_record(db_session, first_event, s1, 0, body="FIRST_BODY_SECRET",
               header={"id": "FIRST_HEADER_SECRET", "cwd": "/FIRST_PATH_SECRET", "version": 4})
    bind_session(db_session, s2, first["id"])
    add_receipt(db_session, first["id"], s1, 1, event_id=first_event.id)

    second_event = add_event(db_session, second["id"], title="SECOND_TITLE_SECRET")
    add_record(db_session, second_event, s3, 0, body="SECOND_BODY_SECRET",
               header={"id": "SECOND_HEADER_SECRET", "cwd": "/SECOND_PATH_SECRET", "version": 4})
    bind_session(db_session, s4, second["id"])
    add_receipt(db_session, second["id"], s3, 1, event_id=second_event.id)

    chat_event = add_event(db_session, chat.id, title="CHAT_TITLE_SECRET")
    add_record(db_session, chat_event, s5, 0, body="CHAT_BODY_SECRET",
               header={"id": "CHAT_HEADER_SECRET", "cwd": "/CHAT_PATH_SECRET", "version": 4})
    add_receipt(db_session, chat.id, s5, 1, event_id=chat_event.id)
    db_session.commit()

    cases = (
        (first["id"], {(s1, False, True), (s2, True, False)},
         ("FIRST_TITLE_SECRET", "FIRST_BODY_SECRET", "FIRST_HEADER_SECRET", "FIRST_PATH_SECRET")),
        (second["id"], {(s3, False, True), (s4, True, False)},
         ("SECOND_TITLE_SECRET", "SECOND_BODY_SECRET", "SECOND_HEADER_SECRET", "SECOND_PATH_SECRET")),
        (chat.id, {(s5, False, True)},
         ("CHAT_TITLE_SECRET", "CHAT_BODY_SECRET", "CHAT_HEADER_SECRET", "CHAT_PATH_SECRET")),
    )
    for library_id, expected_sessions, secrets in cases:
        response = client.get(f"/libraries/{library_id}/overview")
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        data = response.json()
        assert set(data) == OVERVIEW_KEYS
        assert data["library_id"] == library_id
        assert data["event_count"] == 1 and data["open_count"] == 1
        assert data["sealed_count"] == 0 and data["released_count"] == 0
        assert data["turn_count"] == 1 and data["record_count"] == 1
        assert data["session_count"] == len(expected_sessions)
        assert data["sessions"] == [
            {"session_id": session_id, "bound": bound, "has_records": has_records}
            for session_id, bound, has_records in sorted(expected_sessions)
        ]
        assert all(set(session) == SESSION_KEYS for session in data["sessions"])
        assert data["estimated_content_bytes"] == stored_content_bytes(db_session, library_id)
        for secret in ("同名库", *secrets):
            assert secret not in response.text


def test_overview_counts_phases_releases_deleted_turns_and_records(client, db_session):
    library = make_library(client, "Counts")
    s1, s2, s3, s4 = (f"session-{uuid4()}" for _ in range(4))
    open_event = add_event(db_session, library["id"], working_summary="Working 中文")
    released_event = add_event(db_session, library["id"], working_summary="Will release")
    sealed_event = add_event(db_session, library["id"], phase="sealed", summary=deepcopy(SUMMARY))
    deleted_event = add_event(db_session, library["id"], phase="sealed", summary=deepcopy(SUMMARY))
    add_record(db_session, open_event, s1, 0)
    add_record(db_session, open_event, s1, 1)
    add_record(db_session, released_event, s1, 2)
    add_record(db_session, sealed_event, s2, 0)
    add_record(db_session, deleted_event, s3, 0)
    bind_session(db_session, s3, library["id"])
    add_receipt(db_session, library["id"], s1, 2, event_id=open_event.id)
    add_receipt(db_session, library["id"], s2, 0, event_id=sealed_event.id)
    add_receipt(db_session, library["id"], s3, 0, event_id=deleted_event.id)
    add_receipt(db_session, library["id"], s4, 0, status="deleted")
    db_session.commit()

    path = f"/libraries/{library['id']}/overview"
    initial = client.get(path).json()
    assert initial["event_count"] == 4
    assert initial["open_count"] == 2 and initial["sealed_count"] == 2
    assert initial["open_count"] + initial["sealed_count"] == initial["event_count"]
    assert initial["released_count"] == 0
    assert initial["turn_count"] == 3 and initial["record_count"] == 5
    assert initial["session_count"] == 3
    assert initial["estimated_content_bytes"] == stored_content_bytes(db_session, library["id"])
    assert {item["session_id"]: (item["bound"], item["has_records"])
            for item in initial["sessions"]} == {s1: (False, True), s2: (False, True), s3: (True, True)}

    event = client.get(f"/libraries/{library['id']}/events/{released_event.id}").json()
    response = client.post(f"/libraries/{library['id']}/events/{released_event.id}/release",
                           params={"expected_updated_at": event["updated_at"]})
    assert response.status_code == 200, response.text
    after_release = client.get(path).json()
    assert after_release["event_count"] == 4
    assert after_release["open_count"] == 2 and after_release["sealed_count"] == 2
    assert after_release["released_count"] == 1
    assert after_release["turn_count"] == 3 and after_release["record_count"] == 5
    assert after_release["estimated_content_bytes"] == initial["estimated_content_bytes"]

    event = client.get(f"/libraries/{library['id']}/events/{deleted_event.id}").json()
    response = client.delete(f"/libraries/{library['id']}/events/{deleted_event.id}",
                             params={"expected_updated_at": event["updated_at"]})
    assert response.status_code == 204
    after_delete = client.get(path).json()
    assert after_delete["event_count"] == 3
    assert after_delete["open_count"] == 2 and after_delete["sealed_count"] == 1
    assert after_delete["released_count"] == 1
    assert after_delete["turn_count"] == 2 and after_delete["record_count"] == 4
    assert after_delete["session_count"] == 3
    assert after_delete["estimated_content_bytes"] == stored_content_bytes(db_session, library["id"])
    assert {item["session_id"]: (item["bound"], item["has_records"])
            for item in after_delete["sessions"]} == {s1: (False, True), s2: (False, True), s3: (True, False)}
    assert s4 not in {item["session_id"] for item in after_delete["sessions"]}


def test_overview_counts_stored_bytes_for_chinese_text_and_null_fields(client, db_session):
    library = make_library(client, "Bytes")
    event = add_event(db_session, library["id"], working_summary="中文")
    db_session.commit()

    first = client.get(f"/libraries/{library['id']}/overview").json()
    # summary is null and there are no records, so only the six UTF-8 bytes of "中文" count.
    assert first["estimated_content_bytes"] == 6
    assert first["record_count"] == 0 and first["event_count"] == 1

    add_record(db_session, event, "session-bytes", 0, body="正文",
               header={"id": "session-bytes", "cwd": "/字节路径", "version": 4})
    summary = deepcopy(SUMMARY)
    summary["goal"] = "中文目标"
    sealed = add_event(db_session, library["id"], phase="sealed", summary=summary)
    add_record(db_session, sealed, "session-bytes", 1, body="更多中文")
    db_session.commit()

    overview = client.get(f"/libraries/{library['id']}/overview").json()
    assert overview["event_count"] == 2 and overview["record_count"] == 2
    assert overview["estimated_content_bytes"] == stored_content_bytes(db_session, library["id"])
    assert overview["estimated_content_bytes"] > 6


def test_overview_merges_sessions_excludes_prompt_selection_and_paginates(client, db_session):
    target = make_library(client, "Sessions")
    other = make_library(client, "Other sessions")
    seed = "00000000-0000-4000-8000-000000000001"
    plain = seed
    prefixed = "session-" + seed
    record_only = "session-00000000-0000-4000-8000-000000000002"
    selected = "session-00000000-0000-4000-8000-000000000003"

    event = add_event(db_session, target["id"])
    add_record(db_session, event, prefixed, 0)
    add_record(db_session, event, prefixed, 1)
    add_record(db_session, event, record_only, 0)
    bind_session(db_session, plain, target["id"])
    bind_session(db_session, prefixed, target["id"])
    bind_session(db_session, selected, other["id"])
    db_session.flush()
    db_session.add(PromptLibrarySelection(session_id=selected, request_id=str(uuid4()),
                                           library_id=target["id"]))
    db_session.commit()

    path = f"/libraries/{target['id']}/overview"
    first = client.get(path, params={"limit": 2, "offset": 0})
    assert first.status_code == 200, first.text
    data = first.json()
    assert data["session_count"] == 3
    assert data["event_count"] == 1 and data["record_count"] == 3
    assert [item["session_id"] for item in data["sessions"]] == [plain, prefixed]
    assert data["sessions"][0] == {"session_id": plain, "bound": True, "has_records": False}
    assert data["sessions"][1] == {"session_id": prefixed, "bound": True, "has_records": True}
    assert data["next_offset"] == 2
    totals = {key: data[key] for key in OVERVIEW_KEYS if key not in ("sessions", "next_offset")}

    second = client.get(path, params={"limit": 2, "offset": 2}).json()
    assert second["session_count"] == 3
    assert second["next_offset"] is None
    assert [item["session_id"] for item in second["sessions"]] == [record_only]
    assert second["sessions"][0] == {"session_id": record_only, "bound": False, "has_records": True}
    assert {key: second[key] for key in totals} == totals

    beyond = client.get(path, params={"limit": 2, "offset": 99}).json()
    assert beyond["session_count"] == 3
    assert beyond["sessions"] == [] and beyond["next_offset"] is None
    assert {key: beyond[key] for key in totals} == totals

    everyone = client.get(path, params={"limit": 200}).json()
    assert [item["session_id"] for item in everyone["sessions"]] == [plain, prefixed, record_only]
    assert selected not in {item["session_id"] for item in everyone["sessions"]}


def test_overview_validates_parameters_and_handles_empty_library(client):
    library = make_library(client, "Empty")
    path = f"/libraries/{library['id']}/overview"
    empty = client.get(path)
    assert empty.status_code == 200, empty.text
    assert empty.headers["Cache-Control"] == "no-store"
    assert empty.json() == {
        "library_id": library["id"],
        "event_count": 0, "open_count": 0, "sealed_count": 0, "released_count": 0,
        "turn_count": 0, "record_count": 0, "estimated_content_bytes": 0,
        "session_count": 0, "sessions": [], "next_offset": None,
    }
    for params in ({"limit": 0}, {"limit": 201}, {"limit": -1}, {"offset": -1}):
        assert client.get(path, params=params).status_code == 422
    assert client.get("/libraries/not-a-uuid/overview").status_code == 422
    assert client.get(f"/libraries/{uuid4()}/overview").status_code == 404
    assert client.get(path, params={"limit": 200}).status_code == 200


def test_overview_repeated_reads_do_not_create_bindings_events_or_usage(client, db_session):
    library = make_library(client, "Read only")
    event = add_event(db_session, library["id"], working_summary="Body")
    add_record(db_session, event, "session-readonly", 0)
    bind_session(db_session, "session-readonly", library["id"])
    add_receipt(db_session, library["id"], "session-readonly", 0)
    db_session.commit()

    models = (SessionLibraryBinding, EngineeringEvent, EventRecord, TurnReceipt,
              EventUsage, PromptLibrarySelection)

    def row_counts():
        return {model.__name__: db_session.scalar(select(func.count()).select_from(model))
                for model in models}

    before = row_counts()
    changes_before = db_session.execute(text("SELECT total_changes()")).scalar_one()
    path = f"/libraries/{library['id']}/overview"
    for params in ({}, {"limit": 1, "offset": 0}, {"limit": 200}):
        response = client.get(path, params=params)
        assert response.status_code == 200, response.text
    assert row_counts() == before
    assert db_session.execute(text("SELECT total_changes()")).scalar_one() == changes_before
