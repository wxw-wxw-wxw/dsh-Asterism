import pytest

from tests.test_application_intents import make_operation
from tests.test_context_operations import planning, proposal, save, url
from tests.test_session_request_pauses import disk_client, gate, pause_url


def prepared(client, tmp_path):
    owner, plan, operation, intent_route, intent = make_operation(client, tmp_path)
    assert client.put(pause_url(owner, operation)).status_code == 200
    assert client.put(intent_route, json=intent).status_code == 200
    observation = dict(evidence_sha256=intent["evidence_sha256"], observed_seq=intent["expected_seq"],
                       observed_payload_sha256=intent["expected_payload_sha256"], observed_event_sha256="b" * 64)
    return owner, plan, operation, url(owner, operation["id"]) + "/commit", observation


def test_commit_checks_intent_and_atomically_clears_only_its_pause(client, tmp_path):
    owner, plan, operation, route, observation = prepared(client, tmp_path)
    assert client.get(route.replace("/commit", "/resolution")).json() is None
    for mismatch in [{"observed_seq": 1}, {"observed_payload_sha256": "c" * 64}, {"evidence_sha256": "d" * 64}]:
        assert client.put(route, json=dict(observation, **mismatch)).status_code == 409
    assert gate(client, owner).json()["pause"]["operation_id"] == operation["id"]
    response = client.put(route, json=observation)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    receipt = response.json()
    assert receipt == dict(observation, project_id=owner["id"], session_id="session-a", operation_id=operation["id"],
                           state="committed", created_at=receipt["created_at"])
    assert gate(client, owner).json()["pause"] is None
    assert client.put(pause_url(owner, operation)).status_code == 409
    second = save(client, owner, proposal(plan))
    assert client.put(pause_url(owner, second)).status_code == 200
    assert client.put(route, json=observation).json() == receipt
    assert client.put(route, json=dict(observation, observed_event_sha256="c" * 64)).status_code == 409
    assert gate(client, owner).json()["pause"]["operation_id"] == second["id"]


@pytest.mark.parametrize("action, expected", [("release", 409), ("delete", 410), ("disable", 409)])
def test_withdrawn_evidence_does_not_confirm_or_release(client, tmp_path, action, expected):
    owner, plan, operation, route, observation = prepared(client, tmp_path)
    event = f"/projects/{owner['id']}/events/{plan['archive']['events'][1]['id']}"
    if action == "release":
        assert client.post(event + "/release").status_code == 200
    elif action == "delete":
        assert client.delete(event).status_code == 204
    else:
        assert client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False}).status_code == 200
    assert client.put(route, json=observation).status_code == expected
    assert client.get(route.replace("/commit", "/resolution")).json() is None
    assert gate(client, owner).json()["pause"]["operation_id"] == operation["id"]


def test_terminal_transaction_rolls_back_receipt_and_pause_together(client, tmp_path, db_session, monkeypatch):
    owner, _, operation, route, observation = prepared(client, tmp_path)
    with monkeypatch.context() as scope:
        def fail_commit():
            raise RuntimeError("SYNTHETIC_TERMINAL_COMMIT_FAILURE")

        scope.setattr(db_session, "commit", fail_commit)
        with pytest.raises(RuntimeError, match="SYNTHETIC_TERMINAL_COMMIT_FAILURE"):
            client.put(route, json=observation)
    assert client.get(route.replace("/commit", "/resolution")).json() is None
    assert gate(client, owner).json()["pause"]["operation_id"] == operation["id"]
    assert client.put(route, json=observation).status_code == 200


def test_commit_audit_survives_source_delete_and_database_reopen(tmp_path):
    path = tmp_path / "committed.db"
    with disk_client(path) as (client, _):
        owner, plan, operation, route, observation = prepared(client, tmp_path)
        other = planning(client, owner, session="session-b", marker="SYNTHETIC_OTHER_SESSION")
        unrelated = save(client, owner, proposal(other))
        assert client.put(pause_url(owner, unrelated)).status_code == 200
        receipt = client.put(route, json=observation).json()
        event = f"/projects/{owner['id']}/events/{plan['archive']['events'][1]['id']}"
        assert client.delete(event).status_code == 204
    with disk_client(path) as (client, _):
        assert client.get(route.replace("/commit", "/resolution")).json() == receipt
        assert client.get(url(owner, operation["id"]) + "/evidence").status_code == 410
        assert gate(client, owner).json()["pause"] is None
        assert gate(client, owner, "session-b").json()["pause"]["operation_id"] == unrelated["id"]


def test_restart_cannot_abort_an_applying_operation_using_absence(client, tmp_path):
    owner, _, operation, route, observation = prepared(client, tmp_path)
    abort = url(owner, operation["id"]) + "/abort"
    payload = {"evidence_sha256": observation["evidence_sha256"], "proof": "no_application_intent"}
    assert client.put(abort, json=payload).status_code == 409
    assert client.get(route.replace("/commit", "/resolution")).json() is None
    assert gate(client, owner).json()["pause"]["operation_id"] == operation["id"]
    # The originating adapter still knows whether its own append was invoked.
    receipt = client.put(abort, json=dict(payload, proof="append_not_invoked")).json()
    assert receipt["state"] == "aborted"
    assert client.get(route.replace("/commit", "/resolution")).json() == receipt
    assert client.put(route, json=observation).status_code == 409
    assert client.put(pause_url(owner, operation)).status_code == 409
    assert gate(client, owner).json()["pause"] is None


def test_pre_append_abort_prevents_a_delayed_pause_write(client, tmp_path):
    owner, _, operation, intent, payload = make_operation(client, tmp_path)
    abort = url(owner, operation["id"]) + "/abort"
    result = client.put(abort, json={"evidence_sha256": operation["evidence_sha256"], "proof": "append_not_invoked"})
    assert result.status_code == 200
    assert client.put(pause_url(owner, operation)).status_code == 409
    assert client.put(intent, json=payload).status_code == 409
    assert gate(client, owner).json()["pause"] is None


def test_one_automatic_recovery_reservation_across_sqlite_reopen(tmp_path):
    path = tmp_path / "recovery.db"
    with disk_client(path) as (client, _):
        owner, _, operation, _, _ = make_operation(client, tmp_path)
        attempt = url(owner, operation["id"]) + "/recovery-attempt"
        assert client.post(attempt).status_code == 409
        assert client.put(pause_url(owner, operation)).status_code == 200
        assert client.post(attempt).status_code == 204
    with disk_client(path) as (client, _):
        assert client.post(attempt).status_code == 409
        assert gate(client, owner).json()["pause"]["operation_id"] == operation["id"]
