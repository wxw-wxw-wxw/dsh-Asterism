from datetime import timedelta
from uuid import uuid4

from app.models.event_usage import EventUsage
from app.models.memory import utc_now
from tests.test_engineering import SUMMARY, append, batch, event, event_url, project, seal
from tests.test_retrieval import turn


def test_timeline_paginates_by_occurrence_and_excludes_archived_content(client, tmp_path):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    event(client, foreign, "Foreign title")
    recent = event(client, owner, "Recent")
    old = event(client, owner, "Old")
    draft = event(client, owner, "Draft without a source")
    append(client, owner, recent, batch(owner, seq=1000, text_value="Private original"))
    append(client, owner, old, batch(owner, seq=0))
    assert seal(client, owner, recent).status_code == 200
    assert client.post(event_url(owner, recent) + "/release").status_code == 200
    assert client.patch(event_url(owner, old), json={"retained": True}).status_code == 200
    url = f"/projects/{owner['id']}/timeline"

    response = client.get(url, params={"limit": 2})
    assert response.headers["cache-control"] == "no-store"
    page = response.json()
    assert page["project_id"] == owner["id"] and page["project_name"] == owner["name"]
    assert [item["id"] for item in page["events"]] == [draft["id"], recent["id"]]
    assert page["events"][0]["occurred_start_at"] is None
    assert page["events"][1]["status"] == "released"
    assert set(page["events"][1]) == {
        "id", "project_id", "title", "event_type", "phase", "status", "retained",
        "occurred_start_at", "occurred_end_at", "created_at",
    }
    assert page["next_offset"] == 2
    final = client.get(url, params={"limit": 2, "offset": page["next_offset"]}).json()
    assert [item["id"] for item in final["events"]] == [old["id"]]
    assert final["events"][0]["retained"] is True
    assert final["next_offset"] is None
    assert [item["id"] for item in client.get(url, params={"order": "oldest"}).json()["events"]] == [
        old["id"], recent["id"], draft["id"],
    ]
    for status, expected in [("active", [draft["id"], old["id"]]), ("released", [recent["id"]])]:
        assert [item["id"] for item in client.get(url, params={"status": status}).json()["events"]] == expected


def test_timeline_validates_filters_and_returns_empty_or_not_found_explicitly(client, tmp_path):
    owner = project(client, tmp_path, enabled=False)
    url = f"/projects/{owner['id']}/timeline"
    assert client.get(url).json() == {
        "project_id": owner["id"], "project_name": owner["name"], "events": [], "next_offset": None,
    }
    for params in [{"status": "unknown"}, {"order": "ascending"}, {"limit": 0}, {"offset": -1}]:
        assert client.get(url, params=params).status_code == 422
    assert client.get(f"/projects/{uuid4()}/timeline").status_code == 404


def test_timeline_search_uses_turn_channels_before_chronological_pagination(client, tmp_path):
    owner, foreign = project(client, tmp_path), project(client, tmp_path, "foreign")
    _, first = turn(client, owner, title="First", keywords=["ＣＳＶ"], aliases=["表头不匹配"], text="完整排查记录")
    turn(client, owner, start=3, action="continue", title="First", aliases=["表头不匹配"])
    turn(client, owner, start=6, action="switch", title="Unrelated")
    _, last = turn(client, owner, start=9, action="switch", title="Last", aliases=["表头不匹配复盘"])
    turn(client, foreign, aliases=["表头不匹配"], keywords=["csv"])
    timeline = f"/projects/{owner['id']}/timeline"

    def page(**params):
        response = client.get(timeline, params=params)
        assert response.status_code == 200, response.text
        body = response.json()
        return [item["id"] for item in body["events"]], body["next_offset"]

    aliases = {"q": "表头不匹配", "channel": "aliases", "limit": 1}
    assert page(**aliases) == ([last["event_id"]], 1), "time order is independent of exact-match scores"
    assert page(**aliases, offset=1) == ([first["event_id"]], None)
    assert page(**aliases, order="oldest") == ([first["event_id"]], 1)
    assert page(q=" csv ", channel="keywords") == ([first["event_id"]], None)
    assert page(q="完整排查", channel="text") == ([first["event_id"]], None)
    assert page(q="表头", channel="keywords") == ([], None)

    first_url = event_url(owner, {"id": first["event_id"]})
    assert client.post(first_url + "/release").status_code == 200
    assert page(**aliases, status="released") == ([first["event_id"]], None)
    assert page(**aliases, status="active") == ([last["event_id"]], None)
    assert client.delete(first_url).status_code == 204
    assert page(**aliases, status="released") == ([], None)


def test_timeline_date_bounds_overlap_event_span_and_use_created_at_only_without_sources(client, tmp_path):
    owner = project(client, tmp_path)
    _, first = turn(client, owner, keywords=["early"])
    turn(client, owner, start=3, action="continue", keywords=["late"])
    turn(client, owner, start=6, action="switch", title="Exactly at excluded end")
    manual = event(client, owner, "No source yet")
    timeline = f"/projects/{owner['id']}/timeline"

    def ids(**params):
        response = client.get(timeline, params=params)
        assert response.status_code == 200, response.text
        return [item["id"] for item in response.json()["events"]]

    # Same event matches its early term and overlaps the selected dates through its later turn.
    window = {"from_time": "2023-11-15T06:13:20.004+08:00", "until_time": "2023-11-14T22:13:20.006Z"}
    assert ids(**window) == [first["event_id"]]
    assert ids(**window, q="early", channel="keywords") == [first["event_id"]]
    assert ids(from_time=manual["created_at"]) == [manual["id"]]
    for params in [{"from_time": "2026-11-10T00:00:00"},
                   {"from_time": window["until_time"], "until_time": window["from_time"]},
                   {"until_time": "bad"}, {"channel": "vector"}, {"q": " "}]:
        assert client.get(timeline, params=params).status_code == 422


def test_timeline_can_find_metadata_on_events_without_indexed_turns(client, tmp_path):
    owner = project(client, tmp_path)
    manual = event(client, owner, "手工事件标题")
    append(client, owner, manual, batch(owner, text_value="未建立索引的原文"))
    assert seal(client, owner, manual, summary=dict(SUMMARY, goal="手工事件摘要")).status_code == 200
    timeline = f"/projects/{owner['id']}/timeline"
    for text in ["手工事件标题", "手工事件摘要"]:
        assert [row["id"] for row in client.get(timeline, params={"q": text}).json()["events"]] == [manual["id"]]
    for params in [{"q": "未建立索引的原文"}, {"q": "手工事件", "channel": "aliases"}]:
        assert client.get(timeline, params=params).json()["events"] == []


def test_graph_filters_before_paging_and_only_reports_scoped_agent_read_days(client, tmp_path, db_session):
    owner, foreign = project(client, tmp_path), project(client, tmp_path, "foreign")
    active = event(client, owner, "Graph active")
    retained = event(client, owner, "Graph retained")
    outside = event(client, foreign, "Graph foreign")
    assert client.patch(event_url(owner, retained), json={"event_type": "debug", "retained": True}).status_code == 200
    now = utc_now()
    for index, (project_id, event_id, kind, days) in enumerate([
        (owner["id"], retained["id"], "summary_read", 0), (owner["id"], retained["id"], "source_read", 0),
        (owner["id"], retained["id"], "source_read", 5), (owner["id"], retained["id"], "summary_read", 31),
        (owner["id"], active["id"], "search_hit", 0), (owner["id"], active["id"], "user_view", 0),
        (foreign["id"], outside["id"], "summary_read", 0),
    ]):
        db_session.add(EventUsage(project_id=project_id, event_id=event_id, observation_id=f"{index:064x}",
                                  kind=kind, observed_at=now - timedelta(days=days)))
    db_session.commit()
    timeline = f"/libraries/{owner['id']}/timeline"
    response = client.get(timeline, params={"activity": "true", "retained": "true", "event_type": "debug",
                                            "q": "graph", "limit": 1})
    assert response.status_code == 200, response.text
    page = response.json()
    assert [row["id"] for row in page["events"]] == [retained["id"]]
    assert page["next_offset"] is None
    assert page["activity"] == {retained["id"]: {"last_used_at": now.isoformat().replace("+00:00", "Z"),
                                                  "active_days_30d": 2}}
    assert client.get(timeline, params={"activity": "true", "retained": "false"}).json()["activity"] == {}
    assert "activity" not in client.get(timeline).json()
