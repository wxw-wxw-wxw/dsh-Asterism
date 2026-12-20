from uuid import uuid4

from sqlalchemy import func, select

from app.models.event_usage import EventUsage
from tests.test_engineering import append, event, event_url, project, seal


def test_usage_separates_observation_and_submission_and_is_deleted_with_the_event(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    other = project(client, tmp_path, "other")
    episode = event(client, owner)
    append(client, owner, episode)
    assert seal(client, owner, episode).status_code == 200
    base = f"/projects/{owner['id']}/event-usage"
    url = event_url(owner, episode)
    read = {"kind": "summary_read", "event_id": episode["id"], "observation_id": "a" * 64,
            "session_id": "agent-session", "submitted": False}
    hit = {**read, "kind": "search_hit", "observation_id": "b" * 64}
    view = {"kind": "user_view", "event_id": episode["id"], "observation_id": str(uuid4())}
    reference = {"kind": "checkpoint_reference", "event_id": episode["id"],
                 "observation_id": str(uuid4()), "session_id": "agent-session"}

    def write(*items, path=base):
        assert client.post(path, json={"observations": items}).status_code == 204

    write(read, path=f"/projects/{other['id']}/event-usage")
    write({**read, "submitted": True}, reference)  # A submission alone cannot invent a tool receipt.
    assert client.get(url + "/usage").json()["counts"] == {}
    write(read, hit, view)
    write(read, hit, view)
    first = client.get(url + "/usage")
    assert first.headers["Cache-Control"] == "no-store"
    assert first.json()["counts"] == {"summary_read": 1, "search_hit": 1, "user_view": 1}
    assert first.json()["submitted_counts"] == {}
    write({**read, "submitted": True, "session_id": "another-session"})
    assert client.get(url + "/usage").json() == first.json()
    write({**read, "submitted": True})
    confirmed = client.get(url + "/usage").json()
    write({**read, "submitted": True})
    assert client.get(url + "/usage").json() == confirmed
    assert confirmed["submitted_counts"] == {"summary_read": 1}
    assert set(confirmed["recent"][0]) == {"kind", "session_id", "observed_at", "submitted_at"}

    assert client.post(url + "/release").status_code == 200
    write({**read, "observation_id": "c" * 64})
    assert client.get(url + "/usage").json() == confirmed
    assert client.delete(url).status_code == 204
    write(read, hit, view)
    assert client.get(url + "/usage").status_code == 404
    assert db_session.scalar(select(func.count()).select_from(EventUsage)) == 0


def test_usage_rejects_payloads_with_content_and_duplicate_receipts(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    view = {"kind": "user_view", "event_id": episode["id"], "observation_id": str(uuid4())}
    url = f"/projects/{owner['id']}/event-usage"
    assert client.post(url, json={"observations": [{**view, "body": "must not be stored"}]}).status_code == 422
    assert client.post(url, json={"observations": [view, view]}).status_code == 422
    assert client.get(event_url(owner, episode) + "/usage").json()["recent"] == []
