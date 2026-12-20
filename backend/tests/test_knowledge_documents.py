from uuid import uuid4

import pytest


def upload(client, filename, content, **params):
    r = client.post("/knowledge/documents", params={"filename": filename, **params},
                    content=content.encode(), headers={"Content-Type": "application/octet-stream"})
    assert r.status_code == 201, r.text
    return r.json()


@pytest.fixture
def prompt(client, tmp_path):
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    root = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.get(root + "/documents", params={"q": "redis"}).status_code == 404
    assert client.get(root + "/passages", params={"document_id": uuid4(), "version": 1}).status_code == 404
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Documents"}).status_code == 200
    assert client.put(root).status_code == 200
    return root


def test_shortlist_and_current_sources(client, prompt):
    scope = dict(source_product="postgresql", source_release="17")
    old = upload(client, "other.md", "# Redis\n日志", **{**scope, "source_release": "16"})
    doc = upload(client, "selected.md", "# A\n日志 Redis\n# B\nRedis cache", **scope)
    result = client.get(prompt + "/documents", params={"q": "日志", **scope}).json()
    hit, = result["documents"]
    panel = client.get("/knowledge/ranked-documents", params={"q": "日志", **scope})
    assert panel.headers["cache-control"] == "no-store"
    assert panel.json()["documents"] == [hit]
    assert hit["document_id"] == doc["id"] and hit["best"] == [1] and "text" not in hit
    where = {"document_id": doc["id"], "version": 1, **scope}
    rows = client.get(prompt + "/passages", params={**where, "literal": "CACHE"}).json()["matches"]
    assert len(rows) == 1 and rows[0]["citation_id"] == doc["id"] + "/v1/c2"
    for extra in ({"required_term": "absent"}, {"document_id": old["id"]}, {"start": 3}):
        assert client.get(prompt + "/passages", params={**where, **extra}).json()["matches"] == []
    upload(client, "selected.md", "replacement", document_id=doc["id"], expected_version=1)
    assert client.get(prompt + "/passages", params=where).json()["status"] == "source_version_changed"


def test_document_dedup_and_paging(client, prompt):
    for i in range(7):
        upload(client, f"doc{i}.md", "".join(f"# heading{j}\n共享记录\n" for j in range(6)))
    docs = client.get(prompt + "/documents", params={"q": "共享记录", "vector": False}).json()["documents"]
    assert len({d["document_id"] for d in docs}) == 5
    where = dict(document_id=docs[0]["document_id"], version=1)
    first = client.get(prompt + "/passages", params=where).json()
    assert first["next_chunk"] == 4
    assert client.get(prompt + "/passages", params={**where, "start": 4}).json()["next_chunk"] is None
    assert len(client.get(prompt + "/passages", params={**where, "best": docs[0]["best"]}).json()["matches"]) == 2
    assert not client.get(prompt + "/documents", params={"q": "共享", "required_term": "missing"}).json()["documents"]
    assert not client.get(prompt + "/documents", params={"q": "absent", "vector": False}).json()["documents"]


def test_locate_clue_ranks_in_selected_revision_without_relaxing_filters(client, prompt):
    scope = dict(source_product="go", source_release="1.25")
    upload(client, "other.md", "# tx\ntransaction canceled rollback", **scope)
    doc = upload(client, "selected.md", "# A\ntransaction protected\n# B\ntransaction\n"
                 "# C\ntransaction canceled rollback\n# D\n停车收据分开报销", **scope)
    route = prompt + "/passages"
    where = dict(document_id=doc["id"], version=1, **scope)
    query = {**where, "locate": "transaction canceled rollback"}
    result = client.get(route, params=query).json()
    assert [m["chunk"] for m in result["matches"]] == [3, 1]
    assert result["next_chunk"] is None and all(m["document_id"] == doc["id"] for m in result["matches"])
    assert [m["chunk"] for m in client.get(route, params={**query, "required_term": "protected"}).json()["matches"]] == [1]
    assert client.get(route, params={**where, "locate": "停车 报销"}).json()["matches"][0]["chunk"] == 4
    for params in ({"locate": "absent"}, {"source_release": "1.24"}, {"required_term": "unknown"}):
        assert client.get(route, params={**query, **params}).json()["matches"] == []
    for params in ({"best": 1}, {"start": 2}, {"literal": "word"}, {"locate": "x" * 201}):
        assert client.get(route, params={**query, **params}).status_code == 422
    upload(client, "selected.md", "transaction canceled", document_id=doc["id"], expected_version=1)
    assert client.get(route, params=query).json()["status"] == "source_version_changed"
