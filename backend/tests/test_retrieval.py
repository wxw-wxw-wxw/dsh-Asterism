"""Project retrieval preserves source provenance, lifecycle, and ingestion idempotence."""

from datetime import datetime, timezone
from hashlib import sha256
import sqlite3

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session

from app.database import configure_sqlite_foreign_keys
from app.models.engineering import EventRecord
from app.models.event_stream import TurnReceipt
from app.models.turn_search import TurnSearch
from app.repositories.engineering import EngineeringRepository
from app.schemas.engineering import json_identity
from app.services.engineering import EngineeringService
from app.services.retrieval import RetrievalService, visible_text
from tests.test_engineering import event, project
from tests.test_turns import apply, request, root


def url(owner, event_id):
    return f"/projects/{owner['id']}/events/{event_id}"


def lookup(client, owner, q, **filters):
    response = client.get(f"/projects/{owner['id']}/search", params={"q": q, **filters})
    assert response.status_code == 200, response.text
    return response.json()


def turn(client, owner, *, start=0, action="start", session="session-fixture", text="parseCSV failed",
         keywords=None, aliases=None, title="CSV Debug", kind="debug"):
    payload = request(client, owner, start=start, action=action, session=session, title=title, kind=kind)
    payload["events"][1]["data"]["content"][0]["text"] = text
    payload["analysis"]["retrieval"] = {"keywords": keywords or [], "aliases": aliases or []}
    return payload, apply(client, owner, payload, session)


def close(client, owner, receipt, session="session-fixture"):
    response = client.post(root(owner, session) + "/close", json={"expected_current_event_id": receipt["event_id"]})
    assert response.status_code == 200, response.text
    return response.json()


def test_turn_terms_group_into_events_with_exact_source_links(client, tmp_path):
    owner = project(client, tmp_path)
    for start in range(0, 12, 3):
        _, receipt = turn(client, owner, start=start, action="continue" if start else "start",
                          keywords=["parseCSV"], aliases=["表头不匹配"])
    assert lookup(client, owner, "parseCSV")["events"] == [], "open events need explicit audit selection"
    close(client, owner, receipt)
    result = lookup(client, owner, "PARSEcsv")
    assert result["total"] == 1
    hit = result["events"][0]
    assert hit["matched_turn_count"] == 4 and len(hit["matches"]) == 3
    assert hit["version_validity"] == "unchecked"
    assert [row["end_seq"] for row in hit["matches"]] == [11, 8, 5]
    match = hit["matches"][0]
    assert "keywords_exact" in match["matched_fields"]
    metadata = client.get(match["metadata_path"]).json()
    assert metadata["keywords"] == ["parseCSV"] and metadata["aliases"] == ["表头不匹配"]
    assert "search_text" not in metadata
    records = client.get(match["records_path"]).json()
    assert [row["event_seq"] for row in records] == [9, 10, 11]
    assert records[1]["raw_event"]["data"]["content"][0]["text"] == "parseCSV failed"
    assert len(client.get(match["records_path"], params={"limit": 1, "offset": 1}).json()) == 1


def test_turn_anchor_returns_only_a_position_in_the_scoped_visible_source(client, tmp_path):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    records = payload["events"]
    records[1]["data"]["content"][0]["text"] = "中文😀\n" * 1300 + "E_LATE_CUE"
    records.insert(2, {"type": "assistant/message", "seq": 2, "time": 1700000000002, "data": {
        "message": {"content": [{"type": "reasoning", "text": "PRIVATE_ANCHOR"}]},
    }})
    records[-1].update(seq=3, time=1700000000003)
    payload["analysis"]["retrieval"] = {"aliases": ["PRIVATE_ANCHOR", "后段问题"]}
    receipt = apply(client, owner, payload)
    close(client, owner, receipt)
    target = lookup(client, owner, "E_LATE_CUE")["events"][0]["matches"][0]["metadata_path"]
    previous = client.get(target).json()
    assert "source_anchor" not in previous
    found = client.get(target, params={"q": "E_LATE_CUE"})
    assert found.status_code == 200, found.text
    data = found.json()
    assert data.pop("source_anchor") == {"record_offset": 1, "text_offset": 5200}
    assert data == previous
    for clue in ("后段问题", "PRIVATE_ANCHOR", "e_late_cue"):
        assert client.get(target, params={"q": clue}).json()["source_anchor"] is None
    for invalid in ("  ", "x" * 201):
        assert client.get(target, params={"q": invalid}).status_code == 422
    other = project(client, tmp_path, "other")
    assert client.get(target.replace(owner["id"], other["id"]), params={"q": "E_LATE_CUE"}).status_code == 404


def test_literal_alias_and_text_channels_handle_chinese_unicode_and_wildcards(client, tmp_path):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner, text="处理错误 E_CSV_HEADER，进度70%",
                      keywords=["  ＣＳＶ  ", "csv", "E_CSV_HEADER"], aliases=["表头不匹配", "列名不一致"])
    close(client, owner, receipt)
    hit = lookup(client, owner, "csv", channel="keywords")["events"][0]
    metadata = client.get(hit["matches"][0]["metadata_path"]).json()
    assert metadata["keywords"] == ["ＣＳＶ", "E_CSV_HEADER"]
    assert hit["score"] == 60
    assert lookup(client, owner, "表头", channel="aliases")["total"] == 1
    assert lookup(client, owner, "表头", channel="keywords")["total"] == 0
    assert lookup(client, owner, "错误", channel="text")["total"] == 1
    assert lookup(client, owner, "错误", channel="aliases")["total"] == 0
    assert lookup(client, owner, "70%", channel="text")["total"] == 1
    for query in ["missing%", "E_CSV_XEADER", "' OR 1=1 --"]:
        assert lookup(client, owner, query)["total"] == 0


def test_event_summary_matches_do_not_fabricate_turn_provenance(client, tmp_path):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner)
    close(client, owner, receipt)
    hit = lookup(client, owner, "stale cache")["events"][0]
    assert hit["matched_fields"] == ["summary"]
    assert hit["matches"] == [] and hit["matched_turn_count"] == 0
    assert "假设" in hit["summary_preview"]


def test_open_audit_search_accepts_legacy_unstructured_working_summaries(client, tmp_path):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner)
    for text in ['Legacy draft', '{"facts":[{"Legacy":"draft"}]}']:
        assert client.put(url(owner, receipt["event_id"]) + "/working-summary", json={"text": text}).status_code == 200
        hit = lookup(client, owner, "Legacy", phase="all")["events"][0]
        assert hit["phase"] == "open" and hit["matched_fields"] == ["summary"]
        assert hit["matches"] == []


def test_project_and_event_scope_apply_to_search_metadata_edit_and_raw_records(client, tmp_path):
    owner, other = project(client, tmp_path), project(client, tmp_path, "other")
    _, receipt = turn(client, owner, keywords=["private-keyword"])
    close(client, owner, receipt)
    assert lookup(client, other, "private-keyword", phase="all", status="all")["total"] == 0
    path = url(owner, receipt["event_id"]) + "/turns/session-fixture/2"
    wrong_project = path.replace(owner["id"], other["id"])
    second = event(client, owner)
    wrong_event = path.replace(receipt["event_id"], second["id"])
    for wrong in [wrong_project, wrong_event, path.replace("session-fixture", "other-session")]:
        assert client.get(wrong).status_code == 404
        assert client.get(wrong + "/records").status_code == 404
        assert client.put(wrong + "/terms", json={"keywords": ["tamper"], "aliases": []}).status_code == 404
    assert client.get("/projects/missing/search", params={"q": "CSV"}).status_code == 404


def test_released_excluded_by_default_explicit_audit_and_reactivate(client, tmp_path):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner, keywords=["release-test"])
    close(client, owner, receipt)
    path = url(owner, receipt["event_id"])
    timeline = f"/projects/{owner['id']}/timeline"
    original = client.get(path).json()
    records = client.get(path + "/records").json()
    original_version = {"expected_updated_at": original["updated_at"]}
    response = client.post(path + "/release", params=original_version)
    assert response.status_code == 200
    released = response.json()
    assert released["status"] == "released"
    assert released["summary"] == original["summary"]
    assert not client.get(timeline, params={"status": "active"}).json()["events"]
    assert [item["id"] for item in client.get(timeline, params={"status": "released"}).json()["events"]] == [original["id"]]
    assert lookup(client, owner, "release-test")["total"] == 0
    assert lookup(client, owner, "release-test", status="all")["events"][0]["status"] == "released"
    assert lookup(client, owner, "release-test", status="released")["total"] == 1
    assert client.get(path + "/records").json() == records
    assert client.post(path + "/reactivate", params=original_version).status_code == 409
    assert client.get(path).json() == released
    restored = client.post(path + "/reactivate", params={"expected_updated_at": released["updated_at"]})
    assert restored.status_code == 200
    assert restored.json()["status"] == "active"
    assert client.post(path + "/release", params=original_version).status_code == 409
    assert not client.get(timeline, params={"status": "released"}).json()["events"]
    assert lookup(client, owner, "release-test")["total"] == 1


def test_filters_use_matching_turn_times_not_event_span_or_metadata_edit_time(client, tmp_path):
    owner = project(client, tmp_path)
    _, first = turn(client, owner, keywords=["early"])
    _, second = turn(client, owner, start=3, action="continue", keywords=["late"])
    close(client, owner, second)
    instant = datetime.fromtimestamp(1700000000.004, tz=timezone.utc).isoformat()
    assert lookup(client, owner, "early", channel="keywords", after=instant)["total"] == 0
    assert lookup(client, owner, "late", channel="keywords", after=instant)["total"] == 1
    assert lookup(client, owner, "late", channel="keywords", before="2023-11-14T22:13:20.002Z")["total"] == 0
    assert lookup(client, owner, "late", channel="keywords", event_type="work")["total"] == 0
    assert lookup(client, owner, "late", channel="keywords", event_type="debug")["total"] == 1
    path = url(owner, first["event_id"]) + "/turns/session-fixture/2"
    before = client.get(path).json()
    assert client.put(path + "/terms", json={"keywords": ["edited"], "aliases": []}).status_code == 200
    after = client.get(path).json()
    assert before["occurred_end_at"] == after["occurred_end_at"]
    assert lookup(client, owner, "edited", channel="keywords", after="2026-01-01T00:00:00Z")["total"] == 0


def test_terms_can_be_edited_after_sealing_without_summary_changes_or_retry_overwrite(client, tmp_path):
    owner = project(client, tmp_path)
    payload, receipt = turn(client, owner, keywords=["old"])
    sealed = close(client, owner, receipt)
    path = url(owner, receipt["event_id"]) + "/turns/session-fixture/2"
    raw = client.get(path + "/records").json()
    response = client.put(path + "/terms", json={"keywords": ["new"], "aliases": ["新名字"]})
    assert response.status_code == 200
    assert apply(client, owner, payload) == receipt
    assert client.get(path).json()["keywords"] == ["new"]
    assert client.get(url(owner, receipt["event_id"])).json() == sealed
    assert client.get(path + "/records").json() == raw
    assert lookup(client, owner, "old", channel="keywords")["total"] == 0
    assert lookup(client, owner, "新名字", channel="aliases")["total"] == 1


def test_legacy_payload_hash_and_preexisting_receipt_do_not_change(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    payload = request(client, owner)
    receipt = apply(client, owner, payload)
    stored = db_session.get(TurnReceipt, (owner["id"], "session-fixture", 2))
    assert stored.request_hash == sha256(json_identity(payload).encode("utf-8")).hexdigest()
    row = db_session.get(TurnSearch, (owner["id"], "session-fixture", 2))
    assert row.keywords == [] and "Debug" in row.search_text
    # A receipt from an older deployment has no search row. Retry must stay read-only.
    db_session.delete(row)
    db_session.commit()
    assert apply(client, owner, payload) == receipt
    assert db_session.scalar(select(func.count()).select_from(TurnSearch)) == 0


def test_index_failure_rolls_back_source_receipt_and_event_transition(client, tmp_path, db_session, monkeypatch):
    owner = project(client, tmp_path)
    _, first = turn(client, owner, keywords=["existing"])
    before = client.get(root(owner)).json()
    payload = request(client, owner, start=3, action="switch", title="Chat", kind="chat")

    def fail(*args):
        raise RuntimeError("Simulated search material failure")

    monkeypatch.setattr("app.services.turns.make_turn_search", fail)
    with pytest.raises(RuntimeError, match="search material"):
        client.post(root(owner) + "/turns", json=payload)
    assert client.get(root(owner)).json() == before
    assert db_session.scalar(select(func.count()).select_from(TurnSearch)) == 1
    assert db_session.scalar(select(func.count()).select_from(TurnReceipt)) == 1
    assert len(client.get(url(owner, first["event_id"]) + "/records").json()) == 3


def test_delete_cascades_search_material_without_replay_resurrection(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    payload, receipt = turn(client, owner, keywords=["deleted-body"], aliases=["deleted-alias"])
    close(client, owner, receipt)
    path = url(owner, receipt["event_id"])
    assert client.delete(path).status_code == 204
    assert lookup(client, owner, "deleted", status="all", phase="all")["total"] == 0
    assert db_session.scalar(select(func.count()).select_from(TurnSearch)) == 0
    assert db_session.scalar(select(func.count()).select_from(EventRecord)) == 0
    assert client.post(root(owner) + "/turns", json=payload).status_code == 410
    assert db_session.scalar(select(func.count()).select_from(TurnSearch)) == 0
    remaining = db_session.get(TurnReceipt, (owner["id"], "session-fixture", 2))
    assert remaining.event_id is None
    assert not {"keywords", "aliases", "search_text"} & set(TurnReceipt.__table__.columns.keys())


def test_visible_search_projection_excludes_native_context_reasoning_and_provider_streams():
    events = [
        {"type": "user/message", "data": {"source": {"kind": "context-files"}, "content": [{"type": "text", "text": "PRIVATE_NATIVE"}]}},
        {"type": "assistant/message", "data": {"message": {"content": [
            {"type": "reasoning", "text": "PRIVATE_REASONING"}, {"type": "text", "text": "visible answer"}]}, "stream": "PRIVATE_STREAM"}},
        {"type": "tool/call", "data": {"name": "read_file", "arguments": "app.py"}},
        {"type": "tool/result", "data": {"message": {"content": [{"type": "text", "text": "ERROR_CODE"}]}}},
    ]
    text = visible_text(events)
    assert "PRIVATE" not in text
    assert all(value in text for value in ["visible answer", "read_file", "app.py", "ERROR_CODE"])


@pytest.mark.parametrize("filters", [
    {"q": " "}, {"limit": 21}, {"offset": -1}, {"channel": "vector"},
    {"after": "2026-01-01T00:00:00"}, {"after": "2026-01-02T00:00:00Z", "before": "2026-01-01T00:00:00Z"},
])
def test_invalid_queries_rejected(client, tmp_path, filters):
    owner = project(client, tmp_path)
    assert client.get(f"/projects/{owner['id']}/search", params={"q": "csv", **filters}).status_code == 422


def test_terms_and_detail_limits_are_validated(client, tmp_path):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner)
    path = url(owner, receipt["event_id"]) + "/turns/session-fixture/2"
    for terms in [{"keywords": [" "]}, {"keywords": ["x" * 97]}, {"aliases": [str(i) for i in range(13)]},
                  {"keywords": [], "summary": "overwrite"}]:
        assert client.put(path + "/terms", json=terms).status_code == 422
    assert client.get(path + "/records", params={"limit": 201}).status_code == 422


def test_bounded_results_pagination_and_stable_recency_order(client, tmp_path):
    owner = project(client, tmp_path)
    expected = []
    for index in range(7):
        session = f"session-{index}"
        _, receipt = turn(client, owner, start=index * 3, session=session, keywords=["common"], text="x" * 1000)
        close(client, owner, receipt, session)
        expected.insert(0, receipt["event_id"])
    result = lookup(client, owner, "common")
    assert result["total"] == 7 and len(result["events"]) == 5
    assert [hit["event_id"] for hit in result["events"]] == expected[:5]
    tail = lookup(client, owner, "common", offset=5)
    assert [hit["event_id"] for hit in tail["events"]] == expected[5:]
    assert all(len(hit["summary_preview"]) <= 601 and len(hit["matches"][0]["excerpt"]) <= 242
               for hit in result["events"])
    assert "raw_event" not in str(result) and "source_header" not in str(result)


def test_search_metadata_survives_file_database_reopen(client, tmp_path, db_session):
    owner = project(client, tmp_path)
    _, receipt = turn(client, owner, keywords=["persist"], aliases=["持久化"])
    database_path = tmp_path / "search-restored.sqlite3"
    with sqlite3.connect(database_path) as destination:
        db_session.connection().connection.driver_connection.backup(destination)
    engine = create_engine(f"sqlite:///{database_path}")
    configure_sqlite_foreign_keys(engine)
    try:
        with Session(engine) as restored:
            service = RetrievalService(EngineeringService(EngineeringRepository(restored)))
            row = service.turn(owner["id"], receipt["event_id"], "session-fixture", 2)
            assert row.keywords == ["persist"] and row.aliases == ["持久化"]
    finally:
        engine.dispose()
