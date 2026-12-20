from copy import deepcopy

from app.models.context_operation import ContextOperation
from tests.test_context_operations import planning, proposal, save, url
from tests.test_engineering import project
from tests.test_session_request_pauses import disk_client, gate, pause_url


def make_operation(client, tmp_path):
    owner = project(client, tmp_path)
    plan = planning(client, owner)
    saved = save(client, owner, proposal(plan))
    route = url(owner, saved["id"]) + "/application-intent"
    payload = {"evidence_sha256": saved["evidence_sha256"], "expected_seq": len(plan["snapshot"]["events"]),
               "expected_payload_sha256": "a" * 64, "payload_hash_format": "dsh-event-payload-v1"}
    return owner, plan, saved, route, payload


def test_intent_requires_the_same_operation_pause_and_exact_basis(client, tmp_path):
    owner, plan, saved, route, payload = make_operation(client, tmp_path)
    assert client.get(route).json() is None
    assert client.put(route, json=payload).status_code == 409
    assert client.put(pause_url(owner, saved)).status_code == 200
    other = save(client, owner, proposal(plan))
    assert client.put(url(owner, other["id"]) + "/application-intent",
                      json=dict(payload, evidence_sha256=other["evidence_sha256"])).status_code == 409
    assert client.put(route, json=dict(payload, evidence_sha256="b" * 64)).status_code == 409
    assert client.put(route, json=dict(payload, expected_seq=payload["expected_seq"] + 1)).status_code == 409
    assert client.put(route, json=dict(payload, expected_seq=True)).status_code == 422
    assert client.put(route, json=dict(payload, source_body="forbidden")).status_code == 422
    assert client.get(route).json() is None


def test_intent_is_immutable_body_free_and_retained_after_source_delete(client, tmp_path):
    owner, plan, saved, route, payload = make_operation(client, tmp_path)
    assert client.put(pause_url(owner, saved)).status_code == 200
    response = client.put(route, json=payload)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    before = response.json()
    assert before == dict(payload, project_id=owner["id"], session_id="session-a", operation_id=saved["id"],
                          state="applying", created_at=before["created_at"])
    assert client.put(route, json=dict(payload, expected_payload_sha256="c" * 64)).status_code == 409
    assert client.delete(route).status_code == 405
    source = plan["archive"]["events"][1]["id"]
    assert client.delete(f"/projects/{owner['id']}/events/{source}").status_code == 204
    assert client.get(url(owner, saved["id"]) + "/evidence").status_code == 410
    assert client.get(route).json() == before
    assert client.put(route, json=deepcopy(payload)).json() == before
    assert gate(client, owner).json()["pause"]["operation_id"] == saved["id"]


def test_new_intent_cannot_use_released_sources_or_corrupt_evidence(client, tmp_path, db_session):
    owner, plan, saved, route, payload = make_operation(client, tmp_path)
    assert client.put(pause_url(owner, saved)).status_code == 200
    event = f"/projects/{owner['id']}/events/{plan['archive']['events'][1]['id']}"
    assert client.post(event + "/release").status_code == 200
    assert client.put(route, json=payload).status_code == 409
    assert client.post(event + "/reactivate").status_code == 200
    operation = db_session.get(ContextOperation, saved["id"])
    operation.evidence_body += " "
    db_session.commit()
    assert client.put(route, json=payload).status_code == 409
    assert client.get(url(owner, saved["id"]) + "/evidence").status_code == 409
    assert client.get(route).json() is None


def test_intent_persists_after_reopening_and_cannot_be_read_across_projects(tmp_path):
    path = tmp_path / "intent.db"
    with disk_client(path) as (client, _):
        owner, _, saved, route, payload = make_operation(client, tmp_path)
        second = project(client, tmp_path, "other-project")
        assert client.put(pause_url(owner, saved)).status_code == 200
        response = client.put(route, json=payload)
        assert response.status_code == 200
        expected = response.json()
    with disk_client(path) as (client, _):
        assert client.get(route).json() == expected
        assert client.get(url(second, saved["id"]) + "/application-intent").status_code == 404
