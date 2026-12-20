import json
from copy import deepcopy
from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import Base, configure_sqlite_foreign_keys
from app.models.engineering import EventRecord
from app.models.memory import MemoryItem
from app.repositories.engineering import EngineeringRepository
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, ProjectUpdate, RecordBatch
from app.services.engineering import EngineeringConflictError, EngineeringService


SUMMARY = {
    "goal": "Find the cause of the failing test",
    "facts": ["The failing path has been reproduced"],
    "decisions": ["Keep the current SQLite storage"],
    "suggestions": ["Inspect the earlier failing request"],
    "hypotheses": ["A stale cache may be involved"],
    "outcome": "incomplete",
    "outcome_detail": "The investigation was interrupted at about 70 percent",
    "next_steps": ["Continue diagnosis in a later event"],
}


def project(client, tmp_path, name="project", *, enabled=True):
    root = tmp_path / name
    root.mkdir(exist_ok=True)
    response = client.post("/projects", json={
        "name": name, "root_path": str(root), "capture_enabled": enabled,
    })
    assert response.status_code == 201, response.text
    return response.json()


def event(client, owner, title="Debug part 1"):
    response = client.post(f"/projects/{owner['id']}/events", json={"title": title, "event_type": "debug"})
    assert response.status_code == 201, response.text
    return response.json()


def event_url(owner, episode):
    return f"/projects/{owner['id']}/events/{episode['id']}"


def batch(owner, *, seq=0, text_value="Original source", kind="user"):
    return {
        "source_header": {"id": "session-fixture", "version": 4, "cwd": owner["root_path"], "createdAt": 1700000000000},
        "events": [{
            "type": "user/message", "seq": seq, "time": 1700000000000 + seq,
            "surfaceOp": "append",
            "data": {"id": f"message-{seq}", "role": "user", "source": {"kind": kind},
                     "content": [{"type": "text", "text": text_value}]},
        }],
    }


def append(client, owner, episode, payload=None):
    response = client.post(event_url(owner, episode) + "/records", json=payload or batch(owner))
    assert response.status_code == 200, response.text
    return response.json()


def seal(client, owner, episode, *, count=1, summary=None):
    return client.post(event_url(owner, episode) + "/seal", json={
        "expected_record_count": count, "summary": summary or SUMMARY,
    })


def test_project_binding_and_explicit_enable(client, tmp_path):
    root = tmp_path / "disabled"
    root.mkdir()
    created = client.post("/projects", json={"name": "Disabled", "root_path": str(root)}).json()
    assert created["capture_enabled"] is False
    url = f"/projects/{created['id']}"
    assert client.post(url + "/events", json={"title": "Work"}).status_code == 409
    assert client.patch(url, json={"capture_enabled": True}).status_code == 200
    assert client.post(url + "/events", json={"title": "Work"}).status_code == 201
    assert client.get(url).status_code == 200
    assert [item["id"] for item in client.get("/projects").json()] == [created["id"]]
    assert client.post("/projects", json={"name": "Alias", "root_path": str(root / ".")}).status_code == 409


@pytest.mark.parametrize("payload", [
    {"name": "Bad", "root_path": "relative/path"},
    {"name": " ", "root_path": "."},
])
def test_invalid_project_binding_is_rejected(client, payload):
    assert client.post("/projects", json=payload).status_code == 422


def test_source_copy_roundtrip_and_retry_are_lossless(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    payload = batch(owner, text_value="原始内容\n保持原样", kind="context-files")
    payload["events"][0]["extra_native_field"] = {"opaque": [True, 1, None]}
    receipt = append(client, owner, episode, payload)
    retry = append(client, owner, episode, deepcopy(payload))
    assert receipt["created_count"] == 1
    assert retry["created_count"] == 0
    assert retry["existing_count"] == 1
    assert retry["record_ids"] == receipt["record_ids"]
    row = client.get(event_url(owner, episode) + "/records").json()[0]
    assert row["raw_event"] == payload["events"][0]
    assert row["source_header"] == payload["source_header"]
    assert row["source_kind"] == "context-files"
    assert row["role"] == "user"
    assert row["message_id"] == "message-0"
    assert row["occurred_at"].endswith("Z")
    assert client.get(event_url(owner, episode) + f"/records/{row['id']}").json() == row


def test_source_collision_rolls_back_the_entire_batch(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    append(client, owner, episode)
    payload = batch(owner, seq=1)
    payload["events"] += batch(owner, text_value="Changed old source")["events"]
    assert client.post(event_url(owner, episode) + "/records", json=payload).status_code == 409
    rows = client.get(event_url(owner, episode) + "/records").json()
    assert [row["event_seq"] for row in rows] == [0]
    assert rows[0]["raw_event"]["data"]["content"][0]["text"] == "Original source"


def test_json_boolean_and_number_are_not_an_identical_source_retry(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    payload = batch(owner)
    payload["events"][0]["data"]["opaque"] = True
    append(client, owner, episode, payload)
    payload["events"][0]["data"]["opaque"] = 1
    assert client.post(event_url(owner, episode) + "/records", json=payload).status_code == 409


def test_sources_cannot_be_reassigned_to_another_event(client, tmp_path):
    owner = project(client, tmp_path)
    first = event(client, owner)
    second = event(client, owner, "Debug part 2")
    append(client, owner, first)
    assert client.post(event_url(owner, second) + "/records", json=batch(owner)).status_code == 409
    assert client.get(event_url(owner, second) + "/records").json() == []


def test_project_scope_is_required_for_events_records_and_mutations(client, tmp_path):
    first = project(client, tmp_path, "first")
    second = project(client, tmp_path, "second")
    episode = event(client, first)
    receipt = append(client, first, episode)
    wrong = event_url(second, episode)
    assert client.get(f"/projects/{second['id']}/events").json() == []
    assert client.get(wrong).status_code == 404
    assert client.patch(wrong, json={"retained": True}).status_code == 404
    assert client.get(wrong + "/records").status_code == 404
    assert client.get(wrong + f"/records/{receipt['record_ids'][0]}").status_code == 404
    assert client.post(wrong + "/records", json=batch(second)).status_code == 404
    assert seal(client, second, episode).status_code == 404
    assert client.post(wrong + "/release").status_code == 404
    assert client.delete(wrong).status_code == 404
    assert client.get(event_url(first, episode)).status_code == 200


def test_source_header_must_match_the_bound_project(client, tmp_path):
    first = project(client, tmp_path, "first")
    second = project(client, tmp_path, "second")
    episode = event(client, first)
    assert client.post(event_url(first, episode) + "/records", json=batch(second)).status_code == 409


def test_seal_clears_working_summary_and_is_idempotent_without_rewriting(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    url = event_url(owner, episode)
    assert client.put(url + "/working-summary", json={"text": "Rolling progress"}).status_code == 200
    append(client, owner, episode)
    sealed = seal(client, owner, episode)
    assert sealed.status_code == 200, sealed.text
    result = sealed.json()
    assert result["phase"] == "sealed"
    assert result["working_summary"] is None
    assert result["summary"]["outcome"] == "incomplete", "sealed does not mean the task succeeded"
    retried = seal(client, owner, episode).json()
    assert retried["summary"] == result["summary"]
    assert retried["sealed_at"] == result["sealed_at"]
    changed = deepcopy(SUMMARY)
    changed["goal"] = "A rewritten summary"
    assert seal(client, owner, episode, summary=changed).status_code == 409
    assert client.put(url + "/working-summary", json={"text": "Rewrite"}).status_code == 409
    assert client.post(url + "/records", json=batch(owner, seq=1)).status_code == 409
    assert append(client, owner, episode)["created_count"] == 0, "an exact retry does not extend sealed sources"


@pytest.mark.parametrize("field,value", [
    ("summary", SUMMARY), ("phase", "sealed"), ("status", "released"),
    ("project_id", "another-project"), ("title", "Rewritten title"),
    ("working_summary", "User rewrite"),
])
def test_generic_event_patch_cannot_bypass_dedicated_rules(client, tmp_path, field, value):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    assert client.patch(event_url(owner, episode), json={field: value}).status_code == 422


def test_missing_or_partial_sources_do_not_seal(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    assert seal(client, owner, episode).status_code == 409
    append(client, owner, episode)
    assert seal(client, owner, episode, count=2).status_code == 409
    assert client.get(event_url(owner, episode)).json()["phase"] == "open"


def test_metadata_changes_do_not_change_historical_facts_or_summary(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    append(client, owner, episode)
    original = seal(client, owner, episode).json()
    updated = client.patch(event_url(owner, episode), json={
        "event_type": "architecture", "tags": ["重要"], "retained": True,
    }).json()
    assert updated["summary"] == original["summary"]
    assert updated["occurred_start_at"] == original["occurred_start_at"]
    assert updated["occurred_end_at"] == original["occurred_end_at"]
    assert updated["sealed_at"] == original["sealed_at"]
    assert updated["retained"] is True
    assert client.patch(event_url(owner, episode), json={"retained": None}).status_code == 422


def test_guarded_event_metadata_update_rejects_stale_versions(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    url = event_url(owner, episode)
    append(client, owner, episode)
    original = seal(client, owner, episode).json()
    params = {"expected_updated_at": original["updated_at"]}
    changes = {"event_type": "custom", "tags": ["CSV, 表头"], "retained": True}

    saved = client.patch(url, params=params, json=changes)
    assert saved.status_code == 200, saved.text
    current = saved.json()
    assert current["updated_at"] != original["updated_at"]
    assert {key: current[key] for key in changes} == changes
    assert client.patch(url, params=params, json={"tags": [], "retained": False}).status_code == 409
    assert client.get(url).json() == current
    assert current["summary"] == original["summary"]
    assert current["sealed_at"] == original["sealed_at"]
    assert client.patch(url, params={"expected_updated_at": "2026-11-11T01:00:00"},
                        json={"retained": False}).status_code == 422

    page = client.get(f"/projects/{owner['id']}/timeline").json()
    assert page["events"][0]["event_type"] == "custom"
    assert page["events"][0]["retained"] is True


def test_release_preserves_sources_and_reactivate_restores_default_listing(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    url = event_url(owner, episode)
    append(client, owner, episode)
    seal(client, owner, episode)
    released = client.post(url + "/release")
    assert released.status_code == 200
    assert released.json()["released_at"] is not None
    assert client.get(f"/projects/{owner['id']}/events").json() == []
    assert len(client.get(f"/projects/{owner['id']}/events?status=released").json()) == 1
    assert len(client.get(f"/projects/{owner['id']}/events?status=all").json()) == 1
    assert len(client.get(url + "/records").json()) == 1
    assert client.post(url + "/release").status_code == 409
    assert client.post(url + "/reactivate").json()["status"] == "active"
    assert len(client.get(f"/projects/{owner['id']}/events").json()) == 1


def test_disable_stops_new_capture_but_allows_history_management(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    append(client, owner, episode)
    assert client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False}).status_code == 200
    assert client.post(f"/projects/{owner['id']}/events", json={"title": "New"}).status_code == 409
    assert client.post(event_url(owner, episode) + "/records", json=batch(owner, seq=1)).status_code == 409
    assert append(client, owner, episode)["created_count"] == 0
    assert seal(client, owner, episode).status_code == 200
    assert client.post(event_url(owner, episode) + "/release").status_code == 200


def test_delete_removes_only_owned_copies_and_keeps_external_source(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    first = event(client, owner)
    second = event(client, owner, "Another event")
    external = tmp_path / "dsh-original.json"
    external.write_text("Original DSH data", encoding="utf-8")
    receipt = append(client, owner, first)
    append(client, owner, second, batch(owner, seq=1))
    url = event_url(owner, first)
    assert client.get(url + "/records").status_code == 200
    assert client.delete(url).status_code == 204
    assert client.get(url).status_code == 404
    assert client.get(url + f"/records/{receipt['record_ids'][0]}").status_code == 404
    assert db_session.scalar(select(func.count()).select_from(EventRecord)) == 1
    assert len(client.get(event_url(owner, second) + "/records").json()) == 1
    assert external.read_text(encoding="utf-8") == "Original DSH data"


def test_delete_rejects_an_old_revision_after_more_dialogue_is_archived(client, tmp_path):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    episode = event(client, owner, "Event awaiting confirmation")
    url = event_url(owner, episode)
    old_revision = {"expected_updated_at": episode["updated_at"]}
    append(client, owner, episode)
    current = client.get(url).json()
    new_revision = {"expected_updated_at": current["updated_at"]}

    assert client.delete(event_url(foreign, episode), params=new_revision).status_code == 404
    assert client.delete(url, params={"expected_updated_at": "2026-11-11T01:00:00"}).status_code == 422
    assert client.delete(url, params=old_revision).status_code == 409
    assert client.get(url).json() == current
    assert len(client.get(url + "/records").json()) == 1

    deleted = client.delete(url, params=new_revision)
    assert deleted.status_code == 204 and not deleted.content
    assert client.get(url + "/source-page").status_code == 404
    assert client.get(f"/projects/{owner['id']}/timeline").json()["events"] == []


def test_source_copy_does_not_depend_on_the_external_file(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    external = tmp_path / "dsh-source.json"
    external.write_text(json.dumps(batch(owner)), encoding="utf-8")
    append(client, owner, episode, json.loads(external.read_text(encoding="utf-8")))
    external.unlink()
    records = client.get(event_url(owner, episode) + "/records").json()
    assert records[0]["raw_event"]["data"]["content"][0]["text"] == "Original source"


def test_event_listing_uses_source_time_instead_of_import_time(client, tmp_path):
    owner = project(client, tmp_path)
    first = event(client, owner, "Imported first")
    second = event(client, owner, "Actually happened earlier")
    append(client, owner, first)
    older = batch(owner, seq=1)
    older["events"][0]["time"] = 1600000000000
    append(client, owner, second, older)
    items = client.get(f"/projects/{owner['id']}/events").json()
    assert [item["id"] for item in items] == [second["id"], first["id"]]


def test_database_rejects_cross_project_record_even_without_service_checks(client, db_session, tmp_path):
    first = project(client, tmp_path, "first")
    second = project(client, tmp_path, "second")
    episode = event(client, first)
    assert db_session.scalar(text("PRAGMA foreign_keys")) == 1
    bad = EventRecord(
        project_id=second["id"], event_id=episode["id"], dsh_session_id="invalid", event_seq=0,
        event_type="user/message", source_header={}, raw_event={}, occurred_at=datetime.now(timezone.utc),
    )
    db_session.add(bad)
    with pytest.raises(IntegrityError):
        db_session.flush()
    db_session.rollback()
    assert db_session.scalar(select(func.count()).select_from(EventRecord)) == 0


def test_source_order_uses_original_sequences_when_the_clock_moves_backwards(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    later = batch(owner, seq=1)
    later["events"][0]["time"] = 1699999999000
    append(client, owner, episode, later)
    append(client, owner, episode, batch(owner))
    url = event_url(owner, episode)
    assert [row["event_seq"] for row in client.get(url + "/records").json()] == [0, 1]
    assert [row["event_seq"] for row in client.get(url + "/records?limit=1&offset=1").json()] == [1]


@pytest.mark.parametrize("change", [{"seq": True}, {"seq": 2 ** 64}, {"time": -1}, {"time": 1.5}, {"type": ""}])
def test_invalid_raw_envelopes_are_rejected_without_writing(client, tmp_path, change):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    payload = batch(owner)
    payload["events"][0].update(change)
    assert client.post(event_url(owner, episode) + "/records", json=payload).status_code == 422
    assert client.get(event_url(owner, episode) + "/records").json() == []


def test_existing_sqlite_data_survives_new_tables_and_event_reopen(tmp_path):
    database = tmp_path / "core.db"
    root = tmp_path / "repository"
    root.mkdir()
    engine = create_engine(f"sqlite:///{database.as_posix()}")
    configure_sqlite_foreign_keys(engine)
    MemoryItem.__table__.create(engine)
    with Session(engine) as session:
        old = MemoryItem(type="project", title="Legacy", content="Keep this record", scope_type="project")
        session.add(old)
        session.commit()
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as session:
        service = EngineeringService(EngineeringRepository(session))
        owner = service.create_project(ProjectCreate(name="Persistent", root_path=str(root), capture_enabled=True))
        episode = service.create_event(owner.id, EventCreate(title="Persist this event"))
        payload = batch({"root_path": str(root)})
        service.append_records(owner.id, episode.id, RecordBatch.model_validate(payload))
        service.seal(owner.id, episode.id, EventSeal(summary=SUMMARY, expected_record_count=1))
        project_id, event_id = owner.id, episode.id
    engine.dispose()

    reopened = create_engine(f"sqlite:///{database.as_posix()}")
    configure_sqlite_foreign_keys(reopened)
    try:
        with Session(reopened) as session:
            service = EngineeringService(EngineeringRepository(session))
            assert session.scalar(select(MemoryItem)).content == "Keep this record"
            assert service.event(project_id, event_id).summary["outcome"] == "incomplete"
            assert service.records(project_id, event_id, 50, 0)[0].raw_event == payload["events"][0]
    finally:
        reopened.dispose()


@pytest.mark.parametrize("other_action", ["seal", "disable"])
def test_a_second_connection_cannot_write_using_cached_open_or_enabled_state(tmp_path, other_action):
    root = tmp_path / "repository"
    root.mkdir()
    engine = create_engine(f"sqlite:///{(tmp_path / 'two-connections.db').as_posix()}")
    configure_sqlite_foreign_keys(engine)
    Base.metadata.create_all(engine)
    try:
        with Session(engine, expire_on_commit=False) as initial:
            service = EngineeringService(EngineeringRepository(initial))
            owner = service.create_project(ProjectCreate(name="Scoped", root_path=str(root), capture_enabled=True))
            episode = service.create_event(owner.id, EventCreate(title="Open initially"))
            service.append_records(owner.id, episode.id, RecordBatch.model_validate(batch({"root_path": str(root)})))
            project_id, event_id = owner.id, episode.id
        with Session(engine, expire_on_commit=False) as stale, Session(engine, expire_on_commit=False) as other:
            stale_service = EngineeringService(EngineeringRepository(stale))
            cached_event = stale_service.event(project_id, event_id)
            cached_project = stale_service.project(project_id)
            assert cached_event.phase == "open"
            assert cached_project.capture_enabled
            other_service = EngineeringService(EngineeringRepository(other))
            if other_action == "seal":
                other_service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
            else:
                other_service.update_project(project_id, ProjectUpdate(capture_enabled=False))
            with pytest.raises(EngineeringConflictError):
                stale_service.append_records(project_id, event_id, RecordBatch.model_validate(
                    batch({"root_path": str(root)}, seq=1),
                ))
            assert len(stale_service.records(project_id, event_id, 50, 0)) == 1
    finally:
        engine.dispose()
