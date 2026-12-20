from unittest.mock import Mock

import httpx
import pytest

from app.api import retrieval as api
from app.main import app
from app.services import dashscope_rerank
from tests.test_engineering import append, batch, event, event_url, project, seal
from tests.test_retrieval import close, lookup, turn
from tests.test_vector_embedding import FixtureEncoder, claim_job, sessions
from tests.test_vector_indexing import index, run_job


def test_event_scoped_lookup_requires_a_real_turn_match(client, tmp_path):
    owner, other = project(client, tmp_path), project(client, tmp_path, "other")
    _, first = turn(client, owner, keywords=["shared-error"])
    close(client, owner, first)
    _, second = turn(client, owner, session="other-session", keywords=["shared-error"])
    close(client, owner, second, session="other-session")
    scoped = lookup(client, owner, "shared-error", event_id=first["event_id"])["events"]
    assert [item["event_id"] for item in scoped] == [first["event_id"]]
    assert scoped[0]["matches"][0]["session_id"] == "session-fixture"
    assert lookup(client, owner, "stale cache", event_id=first["event_id"])["events"] == []
    assert lookup(client, other, "shared-error", event_id=first["event_id"])["events"] == []


@pytest.fixture
def settings(monkeypatch, tmp_path):
    monkeypatch.setattr(dashscope_rerank, "RERANK_ENV_FILE", tmp_path / ".env.rerank")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "test-key")
    monkeypatch.setenv("DASHSCOPE_HTTP_BASE_URL", "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1")
    monkeypatch.setenv("MEMORYHUB_RERANK_MIN_SCORE", "0.8")


def dashscope_response(results):
    return httpx.Response(200, json={"output": {"results": results}}, request=httpx.Request("POST", "https://test.invalid"))


def test_rerank_routes_filtered_candidates_and_discards_release_during_http(
    client, tmp_path, sessions, index, monkeypatch, settings,
):
    owner, other = project(client, tmp_path), project(client, tmp_path, "foreign")
    _, lexical = turn(client, owner, keywords=["查缓存"], title="Literal candidate", text="ORIGINAL_SOURCE_SENTINEL")
    close(client, owner, lexical)

    def archive(project_row, title, coords, seq):
        entry = event(client, project_row, title=title)
        append(client, project_row, entry, batch(project_row, seq=seq, text_value="ORIGINAL_SOURCE_SENTINEL"))
        assert seal(client, project_row, entry).status_code == 200
        run_job(sessions, index, claim_job(sessions, project_row["id"]), FixtureEncoder(lambda _: coords))
        return entry

    run_job(sessions, index, claim_job(sessions, owner["id"]), FixtureEncoder(lambda _: [0, 1]))
    semantic = archive(owner, "Semantic candidate", [1, 0], 10)
    released = archive(owner, "RELEASED_SENTINEL", [1, 0], 20)
    archive(other, "FOREIGN_SENTINEL", [1, 0], 30)
    assert client.post(event_url(owner, released) + "/release").status_code == 200
    monkeypatch.setattr(api, "SessionLocal", sessions)
    monkeypatch.setattr(app.state, "vector_index", index, raising=False)
    encoder = FixtureEncoder()
    encoder.embed_query = Mock(return_value=[1, 0])
    monkeypatch.setattr(app.state, "vector_query_encoder", encoder, raising=False)
    provider = Mock()
    monkeypatch.setattr(dashscope_rerank.httpx, "post", provider)

    def cloud(url, **request):
        assert url.endswith("/api/v1/services/rerank/text-rerank/text-rerank")
        assert request["headers"] == {"Authorization": "Bearer test-key"}
        assert request["follow_redirects"] is False
        assert request["json"]["model"] == "qwen3-rerank"
        documents = request["json"]["input"]["documents"]
        assert [doc.splitlines()[0] for doc in documents] == ["Literal candidate", "Semantic candidate"]
        assert not any("SENTINEL" in doc for doc in documents)
        return dashscope_response([{"index": 1, "relevance_score": 0.95}, {"index": 0, "relevance_score": 0.7}])

    provider.side_effect = cloud
    path = f"/projects/{owner['id']}/search/reranked"
    response = client.get(path, params={"q": "查缓存"})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    hits = response.json()["events"]
    assert [hit["event_id"] for hit in hits] == [semantic["id"]]
    assert hits[0]["matched_fields"] == ["semantic"] and hits[0]["matches"] == []
    assert hits[0]["rerank_score"] == 0.95
    encoder.embed_query.assert_called_once_with("查缓存")

    def release_during_rerank(*args, **kwargs):
        result = cloud(*args, **kwargs)
        assert client.post(event_url(owner, semantic) + "/release").status_code == 200
        return result

    provider.side_effect = release_during_rerank
    assert client.get(path, params={"q": "查缓存"}).json()["events"] == []
    monkeypatch.delenv("DASHSCOPE_API_KEY")
    assert client.get(path, params={"q": "查缓存"}).status_code == 503
    assert provider.call_count == 2
    assert lookup(client, owner, "查缓存")["events"][0]["event_id"] == lexical["event_id"]


@pytest.mark.parametrize("results", [[], [{"index": 1, "relevance_score": 0.9}],
                                    [{"index": 0, "relevance_score": float("nan")}],
                                    [{"index": 0, "relevance_score": True}]])
def test_reranker_rejects_partial_or_malformed_scores(settings, monkeypatch, results):
    response = Mock()
    response.json.return_value = {"output": {"results": results}}
    monkeypatch.setattr(dashscope_rerank.httpx, "post", Mock(return_value=response))
    with pytest.raises(dashscope_rerank.RerankUnavailable):
        dashscope_rerank.DashScopeReranker.from_environment().rank("test", ["summary"])


def test_reranker_filters_low_scores_and_refuses_a_non_dashscope_host(settings, monkeypatch):
    response = dashscope_response([{"index": 0, "relevance_score": 0.799}])
    monkeypatch.setattr(dashscope_rerank.httpx, "post", Mock(return_value=response))
    assert dashscope_rerank.DashScopeReranker.from_environment().rank("test", ["summary"]) == []
    monkeypatch.setenv("DASHSCOPE_HTTP_BASE_URL", "https://workspace.cn-beijing.maas.aliyuncs.com.example.com/api/v1")
    with pytest.raises(dashscope_rerank.RerankUnavailable):
        dashscope_rerank.DashScopeReranker.from_environment()


def test_local_file_allows_calibration_with_no_cutoff_and_process_values_take_priority(settings, monkeypatch):
    dashscope_rerank.RERANK_ENV_FILE.write_text(
        '# local settings\nDASHSCOPE_API_KEY="file-only"\n'
        'DASHSCOPE_HTTP_BASE_URL=https://dashscope.aliyuncs.com/api/v1\nMEMORYHUB_RERANK_MIN_SCORE=\n',
        encoding="utf-8-sig",
    )
    monkeypatch.delenv("DASHSCOPE_HTTP_BASE_URL")
    monkeypatch.delenv("MEMORYHUB_RERANK_MIN_SCORE")
    ranker = dashscope_rerank.DashScopeReranker.from_environment(for_calibration=True)
    assert ranker.key == "test-key" and ranker.cutoff == 0
    assert ranker.url.startswith("https://dashscope.aliyuncs.com/api/v1/")
    monkeypatch.delenv("DASHSCOPE_API_KEY")
    assert dashscope_rerank.DashScopeReranker.from_environment(for_calibration=True).key == "file-only"
    with pytest.raises(dashscope_rerank.RerankUnavailable):
        dashscope_rerank.DashScopeReranker.from_environment()
