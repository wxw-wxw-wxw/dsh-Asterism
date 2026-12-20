from copy import deepcopy
from hashlib import sha256
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.main import app
from app.models.context_operation import ContextOperation, OperationEventRef, OperationParentRef
from app.models.engineering import EventRecord
from app.repositories.engineering import EngineeringRepository
from app.schemas.engineering import json_identity
from tests.test_engineering import project
from tests.test_turns import apply, request, root


def planning(client, owner, session="session-a", marker="SECRET_A"):
    turns, receipts = [], []
    for start, title in [(0, "CONSTRAINT_" + marker), (3, "DETAIL_" + marker), (6, "TASK_" + marker)]:
        payload = request(client, owner, session=session, start=start,
                          action="start" if start == 0 else "switch", title=title)
        payload["events"][1]["surfaceOp"] = "append"
        turns.extend(payload["events"])
        receipts.append(apply(client, owner, payload, session))
    base = f"/projects/{owner['id']}"
    events = [client.get(base + "/events/" + receipt["event_id"]).json() for receipt in receipts]
    records = [record for event in events for record in client.get(base + "/events/" + event["id"] + "/records").json()]
    return {"schema_version": 1, "selection_mode": "preserve_injections",
        "scope": {"project_id": owner["id"], "session_id": session, "root_path": owner["root_path"], "current_cwd": owner["root_path"]},
        "snapshot": {"session": payload["source_header"], "events": turns, "inheritedEventCount": 0},
        "observation": {"through_seq": 8, "surface_nodes": [1, 4, 7], "content_generation": 0, "activity": "idle"},
        "archive": {"project": client.get(base).json(), "stream": client.get(root(owner, session)).json(),
                    "events": events, "records": records, "receipts": receipts},
        "trigger": {"kind": "event_sealed", "project_id": owner["id"], "session_id": session, "event_id": events[1]["id"]},
        "required": [{"id": "rule", "kind": "project_constraint", "seq": 1, "text": "CONSTRAINT_" + marker},
                     {"id": "task", "kind": "current_task", "seq": 7, "text": "TASK_" + marker}],
        "estimated_token_limit": 1800}


def proposal(plan, parents=()):
    return {"operation_id": str(uuid4()), "candidate_event_id": plan["archive"]["events"][0]["id"],
            "planning_input": deepcopy(plan), "parent_operation_ids": list(parents)}


def url(owner, identity=""):
    return f"/projects/{owner['id']}/operations" + ("/" + identity if identity else "")


def save(client, owner, payload):
    response = client.post(url(owner), json=payload)
    assert response.status_code == 201, response.text
    return response.json()


def test_frozen_roundtrip_body_free_audit_and_no_execution_api(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner))
    saved = save(client, owner, payload)
    assert saved["stage"] == "evidence_only"
    assert saved["evidence_state"] == "available"
    assert "SECRET_A" not in str(saved)
    assert "evidence_body" not in saved
    response = client.get(url(owner, saved["id"]) + "/evidence")
    assert response.status_code == 200, response.text
    value = response.json()
    assert value["body"] == payload
    assert value["hash_format"] == "python-json-v1"
    assert value["executable"] is False
    assert saved["evidence_sha256"] == sha256(json_identity(payload).encode()).hexdigest()
    assert client.get(url(owner)).json() == [saved]
    assert db_session.scalar(select(func.count()).select_from(OperationEventRef)) == 3
    assert client.patch(url(owner, saved["id"]), json={"stage": "COMMITTED"}).status_code == 405
    assert client.delete(url(owner, saved["id"])).status_code == 405
    assert client.get("/memories").json() == []
    assert client.get(f"/projects/{owner['id']}/search", params={"q": saved["id"]}).json()["total"] == 0


def test_exact_retry_is_idempotent_and_cannot_overwrite(client, tmp_path):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner))
    original = save(client, owner, payload)
    assert save(client, owner, deepcopy(payload)) == original
    changed = deepcopy(payload); changed["planning_input"]["estimated_token_limit"] += 1
    assert client.post(url(owner), json=changed).status_code == 409
    assert len(client.get(url(owner)).json()) == 1
    assert client.get(url(owner, original["id"]) + "/evidence").json()["body"] == payload


@pytest.mark.parametrize("change,expected", [
    (lambda p: p["planning_input"]["archive"]["events"].pop(), 409),
    (lambda p: p["planning_input"]["archive"]["records"].pop(), 409),
    (lambda p: p["planning_input"]["archive"]["receipts"].pop(), 409),
    (lambda p: p["planning_input"]["snapshot"]["events"][1]["data"]["content"][0].update(text="FORGED"), 409),
    (lambda p: p["planning_input"]["snapshot"]["session"].update(id="other-session"), 409),
    (lambda p: p["planning_input"]["scope"].update(project_id=str(uuid4())), 409),
    (lambda p: p["planning_input"]["archive"]["events"][0]["summary"].update(goal="Forged"), 409),
    (lambda p: p["planning_input"]["archive"]["events"][0]["summary"].update(
        goal=p["planning_input"]["archive"]["events"][0]["summary"]["goal"] + " "), 409),
    (lambda p: p["planning_input"]["required"][0].update(text="NOT_IN_ORIGINAL"), 422),
    (lambda p: p["planning_input"]["observation"].update(through_seq=7), 422),
    (lambda p: p["planning_input"]["archive"]["events"][0].update(extra_body="HIDDEN"), 422),
    (lambda p: p["planning_input"].update(extra_body="HIDDEN"), 422),
    (lambda p: p["planning_input"]["snapshot"]["events"][1].update(surfaceOp={"op": "replace", "startSeq": 0, "endSeq": 0}), 409),
    (lambda p: p["planning_input"].update(checkpoint_receipts=[{"operation_id": str(uuid4())}]), 422),
])
def test_incomplete_forged_or_untracked_input_is_rejected(client, tmp_path, db_session, change, expected):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner))
    change(payload)
    response = client.post(url(owner), json=payload)
    assert response.status_code == expected, response.text
    assert db_session.scalar(select(func.count()).select_from(ContextOperation)) == 0


def test_non_candidate_delete_purges_direct_and_transitive_bodies_only(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    plans = [planning(client, owner, session="session-" + name, marker="SECRET_" + name) for name in "ABCU"]
    a = proposal(plans[0]); b = proposal(plans[1], [a["operation_id"]]); c = proposal(plans[2], [b["operation_id"]])
    untouched = proposal(plans[3])
    for payload in [a, b, c, untouched]: save(client, owner, payload)
    removed = plans[0]["archive"]["events"][1]["id"]
    assert removed != a["candidate_event_id"]
    assert client.delete(f"/projects/{owner['id']}/events/{removed}").status_code == 204
    for payload in [a, b, c]:
        audit = client.get(url(owner, payload["operation_id"])).json()
        assert audit["evidence_state"] == "purged"
        assert audit["purged_by_event_id"] == removed
        assert "SECRET_" not in str(audit)
        assert client.get(url(owner, payload["operation_id"]) + "/evidence").status_code == 410
        assert db_session.get(ContextOperation, payload["operation_id"], populate_existing=True).evidence_body is None
    assert client.get(url(owner, untouched["operation_id"]) + "/evidence").status_code == 200
    assert client.post(url(owner), json=a).status_code == 410
    assert client.post(url(owner), json=proposal(plans[1], [a["operation_id"]])).status_code == 410
    assert client.post(url(owner), json=proposal(plans[0])).status_code == 409
    assert db_session.scalar(select(func.count()).select_from(ContextOperation)) == 4


def test_release_preserves_body_but_blocks_current_direct_and_parent_use(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    a_plan = planning(client, owner)
    b_plan = planning(client, owner, session="other-session", marker="SECRET_B")
    a = proposal(a_plan); b = proposal(b_plan, [a["operation_id"]])
    save(client, owner, a); save(client, owner, b)
    source = a_plan["archive"]["events"][1]["id"]
    route = f"/projects/{owner['id']}/events/{source}"
    assert client.post(route + "/release").status_code == 200
    for payload in [a, b]:
        assert client.get(url(owner, payload["operation_id"]) + "/evidence").status_code == 409
        assert db_session.get(ContextOperation, payload["operation_id"], populate_existing=True).evidence_body
    assert client.post(url(owner), json=proposal(b_plan, [a["operation_id"]])).status_code == 409
    assert client.post(route + "/reactivate").status_code == 200
    assert client.get(url(owner, b["operation_id"]) + "/evidence").status_code == 200


def test_failed_delete_rolls_back_event_receipts_and_all_evidence(client, tmp_path, db_session, monkeypatch):
    owner = project(client, tmp_path)
    plan = planning(client, owner); payload = proposal(plan); save(client, owner, payload)
    before = client.get(url(owner, payload["operation_id"]) + "/evidence").json()
    original = EngineeringRepository.delete_event
    def fail_after_delete(repository, row):
        original(repository, row)
        repository.session.flush()
        raise RuntimeError("SYNTHETIC_DELETE_FAILURE")
    monkeypatch.setattr(EngineeringRepository, "delete_event", fail_after_delete)
    source = plan["archive"]["events"][1]["id"]
    with pytest.raises(RuntimeError, match="SYNTHETIC_DELETE_FAILURE"):
        client.delete(f"/projects/{owner['id']}/events/{source}")
    assert client.get(f"/projects/{owner['id']}/events/{source}").status_code == 200
    assert client.get(url(owner, payload["operation_id"]) + "/evidence").json() == before
    assert client.get(root(owner, "session-a") + "/turns/5").json()["status"] == "accepted"
    assert db_session.scalar(select(func.count()).select_from(EventRecord)) == 9


def test_scope_and_parent_constraints(client, tmp_path, db_session):
    a = project(client, tmp_path, "project-a"); b = project(client, tmp_path, "project-b")
    first = proposal(planning(client, a)); save(client, a, first)
    other = proposal(planning(client, b))
    assert client.get(url(b, first["operation_id"])).status_code == 404
    assert client.get(url(b, first["operation_id"]) + "/evidence").status_code == 404
    other["parent_operation_ids"] = [first["operation_id"]]
    assert client.post(url(b), json=other).status_code == 404
    own = deepcopy(first); own["operation_id"] = str(uuid4()); own["parent_operation_ids"] = [own["operation_id"]]
    assert client.post(url(a), json=own).status_code == 422
    assert len(client.get(url(a)).json()) == 1
    assert client.get(url(b)).json() == []


def test_database_rejects_cross_project_dependency(client, tmp_path, db_session):
    a = project(client, tmp_path, "a"); b = project(client, tmp_path, "b")
    first = proposal(planning(client, a)); save(client, a, first)
    other_plan = planning(client, b)
    db_session.add(OperationEventRef(project_id=a["id"], operation_id=first["operation_id"],
                                    event_id=other_plan["archive"]["events"][0]["id"]))
    with pytest.raises(IntegrityError): db_session.commit()
    db_session.rollback()
    assert client.get(url(a, first["operation_id"]) + "/evidence").status_code == 200


def test_new_tables_are_additive_and_evidence_survives_reopen(tmp_path):
    path = tmp_path / "existing.db"
    engine = create_engine("sqlite:///" + str(path), connect_args={"check_same_thread": False})
    configure_sqlite_foreign_keys(engine)
    new_names = {"context_operations", "operation_event_refs", "operation_parent_refs", "session_request_pauses",
                 "operation_application_intents", "operation_resolutions", "operation_recovery_attempts"}
    Base.metadata.create_all(engine, tables=[table for table in Base.metadata.sorted_tables if table.name not in new_names])
    def sessions():
        with Session(engine, expire_on_commit=False) as session: yield session
    app.dependency_overrides[get_db] = sessions
    local = TestClient(app)
    try:
        owner = project(local, tmp_path, "persistent-project")
        plan = planning(local, owner)
        Base.metadata.create_all(engine); Base.metadata.create_all(engine)
        payload = proposal(plan); saved = save(local, owner, payload)
        local.close(); engine.dispose()
        engine = create_engine("sqlite:///" + str(path), connect_args={"check_same_thread": False})
        configure_sqlite_foreign_keys(engine)
        reopened = TestClient(app)
        try:
            assert reopened.get(url(owner, saved["id"]) + "/evidence").json()["body"] == payload
            assert len(reopened.get(f"/projects/{owner['id']}/events").json()) == 3
        finally: reopened.close()
    finally:
        local.close(); app.dependency_overrides.clear(); engine.dispose()


@pytest.mark.parametrize("change,expected", [
    (lambda p: p["planning_input"].update(schema_version=True), 422),
    (lambda p: p["planning_input"].update(estimated_token_limit=True), 422),
    (lambda p: p["planning_input"]["required"][1].update(id="rule"), 422),
    (lambda p: p["planning_input"]["snapshot"]["session"].update(hidden_body="UNTRACKED_PRIVATE"), 409),
    (lambda p: p["planning_input"]["snapshot"]["events"][1]["data"]["content"][0].update(text="X" * 1048576), 422),
])
def test_strict_json_and_scope_boundaries(client, tmp_path, change, expected):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner)); change(payload)
    assert client.post(url(owner), json=payload).status_code == expected
    assert client.get(url(owner)).json() == []


def test_only_the_observed_body_free_native_control_marker_can_be_unarchived(client, tmp_path):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner))
    plan = payload["planning_input"]
    plan["snapshot"]["events"].append({"seq": 9, "time": 1700000000010, "type": "session/end-seed", "data": {}})
    plan["observation"]["through_seq"] = 9
    save(client, owner, payload)
    changed = deepcopy(payload); changed["operation_id"] = str(uuid4())
    changed["planning_input"]["snapshot"]["events"][-1]["data"] = {"copied_body": "UNTRACKED"}
    assert client.post(url(owner), json=changed).status_code == 409


def test_current_metadata_must_match_on_new_save_but_never_rewrites_old_basis(client, tmp_path):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner)); saved = save(client, owner, payload)
    event_id = payload["candidate_event_id"]
    changed = client.patch(f"/projects/{owner['id']}/events/{event_id}", json={"tags": ["reviewed"]}).json()
    next_payload = deepcopy(payload); next_payload["operation_id"] = str(uuid4())
    assert client.post(url(owner), json=next_payload).status_code == 409
    next_payload["planning_input"]["archive"]["events"][0] = changed
    save(client, owner, next_payload)
    assert client.get(url(owner, saved["id"]) + "/evidence").json()["body"] == payload


def test_disabled_recording_does_not_erase_history_but_rejects_new_evidence(client, tmp_path):
    owner = project(client, tmp_path)
    payload = proposal(planning(client, owner)); saved = save(client, owner, payload)
    assert client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False}).status_code == 200
    changed = deepcopy(payload); changed["operation_id"] = str(uuid4())
    assert client.post(url(owner), json=changed).status_code == 409
    assert client.get(url(owner, saved["id"]) + "/evidence").status_code == 200
