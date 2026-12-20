from datetime import timedelta
from uuid import uuid4

from sqlalchemy import func, select

from app.models.me import MeReadDay, MeRetention
from app.models.memory import utc_now
from tests.test_retrieval import close, turn
from tests.test_engineering import project


def test_me_is_user_managed_and_session_grants_are_independent(client, tmp_path):
    first, second = [str(uuid4()) for _ in range(2)]
    for sid in (first, second):
        assert client.put(f"/session-library-bindings/{sid}", json={
            "workspace_root": str(tmp_path), "new_library_name": sid,
        }).status_code == 200
    ordinary = client.post("/memories", json={"type": "preference", "title": "高亮", "content": "其他数据"}).json()
    fields = {"type": "preference", "title": "高亮主题", "content": "我更喜欢深色主题。"}
    created = client.post("/me/items", json=fields)
    assert created.status_code == 201, created.text
    item = created.json()
    url = f"/me/items/{item['id']}"
    assert client.get(f"/memories/{item['id']}").status_code == 404
    assert client.patch(f"/memories/{item['id']}", json={"content": "changed"}).status_code == 404
    assert [row["id"] for row in client.get("/memories").json()] == [ordinary["id"]]
    assert client.post(f"/me/items/{ordinary['id']}", json={"action": "delete", "version": 1,
        "expected_updated_at": item["updated_at"]}).status_code == 404
    assert client.get("/me/items").json()["items"] == [item]
    assert client.put(f"/me/sessions/{uuid4()}", json={"enabled": True}).status_code == 404

    def search(sid):
        response = client.get(f"/me/sessions/{sid}/search", params={"q": "高亮"})
        assert response.headers["Cache-Control"] == "no-store"
        return response.json()["items"]

    access = f"/me/sessions/{first}"
    assert client.get(access).json() == {"enabled": False}
    assert search(first) == []
    assert client.put(access, json={"enabled": True}).json() == {"enabled": True}
    assert search(second) == []
    assert search(first) == [{"id": item["id"], **fields}]
    def change(previous, action, **values):
        return client.post(url, json={**values, "action": action, "version": previous["version"],
                                    "expected_updated_at": previous["updated_at"]})

    updated = change(item, "edit", **{**fields, "content": "浅色主题"}).json()
    assert updated["version"] == 2 and search(first)[0]["content"] == "浅色主题"
    assert change(item, "delete").status_code == 409
    released = change(updated, "release").json()
    assert released["status"] == "released"
    assert search(first) == []
    restored = change(released, "reactivate").json()
    assert restored["status"] == "active"
    assert len(search(first)) == 1
    assert client.put(access, json={"enabled": False}).json() == {"enabled": False}
    assert search(first) == []
    assert change(restored, "delete").status_code == 204
    assert client.get("/me/items").json()["items"] == []


def test_me_retention_and_read_days_remain_independent_of_recall_and_lifecycle(client, db_session, tmp_path):
    session = str(uuid4())
    client.put(f"/session-library-bindings/{session}", json={"workspace_root": str(tmp_path), "new_library_name": "Fixture"})
    access = f"/me/sessions/{session}"
    fields = {"type": "preference", "title": "Display settings", "content": "Use indigo"}
    item = client.post("/me/items", json=fields).json()
    ordinary = client.post("/memories", json=fields).json()
    memory_id = item["id"]
    assert item["retained"] is False and item["activity"] is None

    def change(previous, action, **values):
        return client.post(f"/me/items/{memory_id}", json={"action": action, "version": previous["version"],
            "expected_updated_at": previous["updated_at"], **values})

    def observe(*items):
        return client.post(access + "/read-activity", json={"items": [
            {key: entry[key] for key in ("id", "updated_at")} for entry in items]}).json()["recorded"]

    def latest():
        return client.get("/me/items").json()["items"][0]

    assert observe(item) == 0
    assert client.put(access, json={"enabled": True}).status_code == 200
    hit, = client.get(access + "/search", params={"q": "indigo", "include_revision": "true"}).json()["items"]
    assert hit["updated_at"] == item["updated_at"] and latest()["activity"] is None
    assert change(item, "set_retained", retained="true").status_code == 422
    assert change(item, "set_retained", retained=True, title="different title").status_code == 422
    pinned = change(item, "set_retained", retained=True).json()
    assert pinned["retained"] is True and pinned["activity"] is None and pinned["version"] == item["version"] + 1
    assert change(item, "set_retained", retained=False).status_code == 409
    assert observe(hit) == observe(ordinary) == 0
    assert observe(pinned) == observe(pinned) == 1
    assert latest()["version"] == pinned["version"] and latest()["activity"]["active_days_30d"] == 1
    assert db_session.scalar(select(func.count()).select_from(MeReadDay)) == 1

    for days in (7, 31):
        when = utc_now() - timedelta(days=days)
        db_session.add(MeReadDay(memory_id=memory_id, day=when.date(), last_used_at=when))
    db_session.commit()
    assert latest()["activity"]["active_days_30d"] == 2
    released = change(pinned, "release").json()
    assert released["retained"] and released["activity"]["active_days_30d"] == 2
    assert observe(released) == 0
    assert client.get(access + "/search", params={"q": "indigo"}).json()["items"] == []
    restored = change(released, "reactivate").json()
    assert client.put(access, json={"enabled": False}).status_code == 200
    assert observe(restored) == 0
    unpinned = change(restored, "set_retained", retained=False).json()
    assert not unpinned["retained"] and unpinned["activity"]["active_days_30d"] == 2
    pinned_again = change(unpinned, "set_retained", retained=True).json()
    assert change(pinned_again, "delete").status_code == 204
    assert db_session.scalar(select(func.count()).select_from(MeReadDay)) == 0
    assert db_session.get(MeRetention, memory_id) is None


def test_me_source_moves_with_record_and_disappears_when_original_is_deleted(client, db_session, tmp_path):
    from app.models.engineering import Project

    chat = Project(name="Chat", library_kind="chat")
    db_session.add(chat)
    db_session.commit()
    owner = project(client, tmp_path)
    sid = str(uuid4())
    binding = client.put(f"/session-library-bindings/{sid}", json={"workspace_root": owner["root_path"], "library_id": owner["id"]})
    assert binding.status_code == 200, binding.text
    _, receipt = turn(client, owner, session=sid, text="始终显示行号")
    event = close(client, owner, receipt, session=sid)
    event_path = f"/libraries/{owner['id']}/events/{event['id']}"
    source_id = client.get(event_path + "/source-page").json()["records"][0]["record_id"]
    me = client.post("/me/items", json={"type": "preference", "title": "编辑器", "content": "显示行号", "source_record_id": source_id})
    assert me.status_code == 201, me.text
    source = f"/me/items/{me.json()['id']}/source"
    assert client.get(source).json()["text"] == "始终显示行号"
    moved = client.post(event_path + "/archive-destination", json={"expected_updated_at": event["updated_at"], "library_id": chat.id})
    assert moved.status_code == 200, moved.text
    assert client.get(source).json()["library_id"] == chat.id
    assert client.delete(f"/libraries/{chat.id}/events/{event['id']}",
                         params={"expected_updated_at": moved.json()["updated_at"]}).status_code == 204
    assert client.get(source).status_code == 404
    kept = client.get("/me/items").json()["items"][0]
    assert kept["source_record_id"] is None and kept["content"] == "显示行号"


def test_agent_proposals_require_human_review_and_are_idempotent(client, db_session, tmp_path):
    from app.models.me import MeSuggestion

    sid = str(uuid4())
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Fixture"}).status_code == 200
    assert client.put(f"/me/sessions/{sid}", json={"enabled": True}).status_code == 200
    proposal = {"type": "preference", "title": "Reply style", "content": "Prefers short replies", "message_id": str(uuid4()), "event_seq": 12}
    route = f"/me/sessions/{sid}/suggestions"
    assert client.post(f"/me/sessions/{uuid4()}/suggestions", json=proposal).status_code == 404
    assert client.post(route, json={**proposal, "state": "active"}).status_code == 422
    assert client.post(route, json=proposal).json() == {"state": "pending"}
    assert client.post(route, json={**proposal, "content": "Second attempt"}).json() == {"state": "already_submitted"}
    assert client.get("/me/items").json()["items"] == []
    assert client.get(f"/me/sessions/{sid}/search", params={"q": "reply"}).json() == {"items": []}
    suggestion, = client.get("/me/suggestions").json()["items"]
    assert suggestion["content"] == proposal["content"]
    review = f"/me/suggestions/{suggestion['id']}"
    edited = {"type": "preference", "title": "Reply style", "content": "Prefer short replies for status updates"}
    accepted = client.post(review + "/accept", json=edited)
    assert accepted.status_code == 201, accepted.text
    assert client.post(review + "/accept", json=edited).status_code == 409
    assert client.get("/me/suggestions").json()["items"] == []
    assert client.get("/me/items").json()["items"] == [accepted.json()]
    assert accepted.json()["source_session_id"] == sid and accepted.json()["source_event_seq"] == 12
    assert client.get(f"/me/sessions/{sid}/search", params={"q": "reply"}).json()["items"][0]["content"] == edited["content"]

    second = {**proposal, "message_id": str(uuid4())}
    assert client.post(route, json=second).json()["state"] == "pending"
    dismissed, = client.get("/me/suggestions").json()["items"]
    assert client.post(f"/me/suggestions/{dismissed['id']}/dismiss").status_code == 204
    assert client.post(route, json=second).json()["state"] == "already_submitted"
    assert client.get("/me/suggestions").json()["items"] == []
    for item in (suggestion, dismissed):
        row = db_session.get(MeSuggestion, item["id"], populate_existing=True)
        assert row.content is None and row.title is None and row.type is None
