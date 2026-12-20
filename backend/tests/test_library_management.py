from copy import deepcopy
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from app.models import EventRecord, EventVectorCleanupTask, EventVectorJob, TurnSearch
from app.repositories.engineering import EngineeringRepository
from tests.test_chat_event_moves import chat_event
from tests.test_engineering import append, batch, event, event_url, project
from tests.test_vector_embedding import archived_event, claim_job, sessions
from tests.test_vector_indexing import coordinates, index
from app.services.vector_cleanup import VectorCleanupExecutor


def prepare(client, db, root):
    binding, owner, chat, current, live = chat_event(client, db, root)
    alt = client.post("/libraries", json={"name": owner["name"], "kind": "custom"}).json()["id"]
    sid = live["source_header"]["id"]
    plan = {"session_id": sid, "workspace": str(root), "spans": [{"start": 4, "end": 6}]}
    payload = {k: deepcopy(live[k]) for k in ("events", "analysis", "source_header")}
    payload["analysis"]["retrieval"] = {"keywords": ["alpha"], "aliases": ["first"]}
    payload["session_id"] = sid
    for row in payload["events"]:
        row["seq"] += 4
    return binding, owner, chat, current, alt, plan, payload


def preview(client, key, plan):
    r = client.post(f"/libraries/{key}/history/plan", json=plan)
    assert r.status_code == 200, r.text
    return r.json()["spans"][0]


def put(client, key, plan, payload):
    path = f"/libraries/{key}/history/turn"
    body = dict(payload, preview=preview(client, key, plan)["preview"])
    result = client.post(path, json=body)
    assert result.status_code == 200, result.text
    assert client.post(path, json=body).status_code == 409
    return result.json()["event_id"]


def test_history_is_independent_and_deleted_receipts_stay_deleted(client, db_session, tmp_path):
    binding, owner, chat, current, alt, plan, payload = prepare(client, db_session, tmp_path)
    original = client.get(binding + "/archive/progress").json()
    assert original["event_id"] == current
    event = put(client, alt, plan, payload)
    assert preview(client, owner["id"], plan)["state"] == "duplicate"
    assert preview(client, chat, dict(plan, spans=[{"start": 5, "end": 7}]))["state"] == "conflict"
    assert client.get(binding + "/archive/progress").json() == original
    assert client.get(binding).json()["library"]["id"] == owner["id"]
    row = client.get(f"/libraries/{alt}/events/{event}").json()
    assert row["phase"] == "sealed" and row["occurred_start_at"].startswith("2023-11-14")
    search = db_session.scalar(select(TurnSearch).where(TurnSearch.event_id == event))
    assert search.aliases == ["first"] and search.keywords == ["alpha"]
    path = f"/libraries/{alt}/deletion"
    impact = client.get(path).json()
    assert impact["sessions"] == [] and impact["record_count"] == 3
    assert client.post(path, json={"confirm_name": impact["name"], "preview": impact["preview"]}).status_code == 200
    assert preview(client, owner["id"], plan)["state"] == "deleted"
    assert client.get(binding + "/archive/progress").json() == original
    assert not db_session.execute(text("pragma foreign_key_check")).all()


def test_delete_requires_fresh_plan_and_compatible_explicit_transfer(client, db_session, tmp_path):
    binding, owner, chat, current, alt, plan, payload = prepare(client, db_session, tmp_path)
    key = owner["id"]
    path = f"/libraries/{key}/deletion"
    assert client.get(f"/libraries/{chat}/deletion").status_code == 409
    body = {"preview": client.get(path).json()["preview"], "confirm_name": owner["name"], "replacement_id": alt}
    event = put(client, key, plan, payload)
    assert client.post(path, json=body).status_code == 409
    job = EventVectorJob(project_id=key, event_id=event, model_key="test", dimensions=4, input_sha256="a"*64)
    db_session.add(job)
    db_session.commit()
    body["preview"] = client.get(path).json()["preview"]
    for change in [{"replacement_id": None}, {"replacement_id": chat}, {"replacement_id": key}, {"confirm_name": "stale"}]:
        assert client.post(path, json={**body, **change}).status_code == 409
    assert client.get(binding).json()["library"]["id"] == key
    result = client.post(path, json=body)
    assert result.status_code == 200, result.text
    assert client.get(binding).json()["library"]["id"] == alt
    assert client.get(f"/libraries/{key}").status_code == 404
    assert client.get(binding + "/archive/progress").json()["event_id"] == current
    assert client.get(f"/libraries/{alt}/overview").json()["event_count"] == 0
    assert db_session.scalar(select(EventVectorCleanupTask).where(EventVectorCleanupTask.event_id == event))
    assert not db_session.scalar(select(EventRecord).where(EventRecord.event_id == event))
    assert preview(client, alt, plan)["state"] == "deleted"


def test_rollback_during_delete(client, db_session, tmp_path, monkeypatch):
    binding, owner, _, _, alt, plan, payload = prepare(client, db_session, tmp_path)
    key = owner["id"]
    event = put(client, key, plan, payload)
    path = f"/libraries/{key}/deletion"
    cmd = dict(confirm_name=owner["name"], preview=client.get(path).json()["preview"], replacement_id=alt)
    def fail(*args):
        raise RuntimeError("forced cleanup failure")
    monkeypatch.setattr(EngineeringRepository, "delete_event", fail)
    with pytest.raises(RuntimeError, match="forced cleanup failure"):
        client.post(path, json=cmd)
    assert client.get(binding).json()["library"]["id"] == key
    assert client.get(f"/libraries/{key}/events/{event}").status_code == 200
    assert preview(client, key, plan)["state"] == "duplicate"


def test_history_checks_workspace_bounds_and_unbound_source(client, db_session, tmp_path):
    binding, owner, chat, current, alt, plan, payload = prepare(client, db_session, tmp_path)
    path = f"/libraries/{alt}/history/"
    assert client.post(path+"plan", json=dict(plan, workspace=str(tmp_path.parent))).status_code == 409
    plan["session_id"] = payload["session_id"] = payload["source_header"]["id"] = "session-" + str(uuid4())
    ticket = preview(client, alt, plan)["preview"]
    broken = deepcopy(payload)
    broken["events"].pop()
    assert client.post(path+"turn", json=dict(broken, preview=ticket)).status_code == 422
    assert client.post(path+"turn", json=dict(payload, preview=preview(client, chat, plan)["preview"])).status_code == 409
    put(client, alt, plan, payload)
    assert client.get("/session-library-bindings/" + plan["session_id"]).status_code == 404


def test_real_chroma_cleanup_after_library_is_gone(client, archived_event, sessions, index):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    project, space, event = coordinates(claim)
    other = uuid4()
    index.upsert(project, space, event, [1, 0])
    index.upsert(other, space, event, [1, 0])
    path = f"/libraries/{project}/deletion"
    impact = client.get(path).json()
    result = client.post(path, json={"preview": impact["preview"], "confirm_name": owner["name"]})
    assert result.status_code == 200, result.text
    assert client.get(f"/libraries/{project}").status_code == 404
    assert VectorCleanupExecutor(sessions, index).execute_next(str(project))
    assert not index.contains(project, space, event)
    assert index.contains(other, space, event)


def test_unreceipted_deleted_source_cannot_be_reimported(client, tmp_path):
    library = project(client, tmp_path)
    item = event(client, library)
    raw = batch(library, seq=2)
    sid = raw["source_header"]["id"] = "session-" + str(uuid4())
    append(client, library, item, raw)
    plan = dict(session_id=sid, workspace=library["root_path"], spans=[dict(start=1, end=3)])
    assert preview(client, library["id"], plan)["state"] == "conflict"
    assert client.delete(event_url(library, item)).status_code == 204
    assert preview(client, library["id"], plan)["state"] == "deleted"
