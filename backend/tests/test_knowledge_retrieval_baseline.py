"""Fixed Knowledge passages and questions with independently specified source expectations."""

from uuid import uuid4

from tests.test_knowledge import pdf_fixture, upload


DOCUMENTS = {
    "sync.md": ("# 同步运维\n## 快照\n快照保留期为十四天，从成功写入时开始计时。\n"
                "## 异常重试\n间隔采用指数退避，首次等待四十秒。\n"
                "## 同步校验\n凭据校\n验失败时，暂停队列并通知值班人员。"),
    "network.md": ("# Network runbook\n## Warm failover\nThe failover uses a warm standby.\n"
                   "## Handshake\nThe handshake timeout is 13 seconds.\n"
                   "## Backoff\nThe jitter ceiling is 800 milliseconds."),
    "perm.md": ("#权限说明\n## 审批\n改动生产权限需要两名管理员审批。\n"
                "## 锁定\n账号锁定窗口为三十分钟。\n"
                "## 操作码\n故障标识为 E-SYNC-204。"),
}

# Each target fixes filename, page or chapter, and the actual supporting text before measurement.
CASES = [
    ("exact", "快照保留期", "sync.md", "同步运维 / 快照", "十四天"),
    ("exact", "指数退避", "sync.md", "同步运维 / 异常重试", "四十秒"),
    ("exact", "HANDSHAKE timeout", "network.md", "Network runbook / Handshake", "13 seconds"),
    ("exact", "Ｅ－ＳＹＮＣ－２０４", "perm.md", "操作码", "E-SYNC-204"),
    ("exact", "amber", "manual.pdf", 2, "Amber calibration is 47 seconds"),
    ("exact", "管理员审批", "perm.md", "审批", "两名管理员"),
    ("layout", "凭据校验", "sync.md", "同步运维 / 同步校验", "暂停队列"),
    ("layout", "快照 保留期", "sync.md", "同步运维 / 快照", "十四天"),
    ("layout", "warm-standby", "network.md", "Network runbook / Warm failover", "warm standby"),
    ("phrasing", "快照会保留多久？", "sync.md", "同步运维 / 快照", "十四天"),
    ("phrasing", "握手等多久才中断？", "network.md", "Network runbook / Handshake", "13 seconds"),
    ("phrasing", "How long is the handshake timeout?", "network.md", "Network runbook / Handshake", "13 seconds"),
    ("phrasing", "修改线上授权要几个人同意？", "perm.md", "审批", "两名管理员"),
    ("phrasing", "jitter ceiling?", "network.md", "Network runbook / Backoff", "800 milliseconds"),
    ("negative", "Does the handshake require a certificate?", None, None, None),
    ("negative", "凭据状态码", None, None, None),
    ("negative", "不存在的卫星遥测阈值", None, None, None),
    ("negative", "Magenta calibration is 19 seconds", None, None, None),
]
EXPECTED = {"exact": (6, 6, 6), "layout": (3, 3, 3), "phrasing": (2, 2, 5), "negative": (0, 4, 4)}


def test_fixed_knowledge_retrieval(client, tmp_path):
    for filename, content in DOCUMENTS.items():
        assert upload(client, filename, content.encode()).status_code == 201
    old = upload(client, "manual.pdf", pdf_fixture("Obsidian legacy code", "Amber calibration is 19 seconds")).json()
    assert upload(client, "manual.pdf", pdf_fixture("Laser bench", "Amber calibration is 47 seconds"),
                  document_id=old["id"], expected_version=1).status_code == 201
    session = str(uuid4())
    assert client.put(f"/session-library-bindings/{session}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Knowledge evaluation"}).status_code == 200
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    access = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.put(access).status_code == 200

    counts = {}
    citations = 0
    for category, query, filename, location, evidence in CASES:
        response = client.get(access + "/search", params={"q": query})
        assert response.status_code == 200, response.text
        matches = response.json()["matches"]
        assert len(matches) <= 3
        for hit in matches:
            assert hit["is_current"] is True
            assert hit["version"] == (2 if hit["filename"] == "manual.pdf" else 1)
            citation = client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}")
            assert citation.json() == hit
            citations += 1
        rank = next((position for position, hit in enumerate(matches, 1)
                     if hit["filename"] == filename and evidence in hit["text"]
                     and location == (hit["page"] if isinstance(location, int) else hit["section"])), None)
        passed = not matches if filename is None else rank is not None
        first, found, total = counts.get(category, (0, 0, 0))
        counts[category] = (first + (rank == 1), found + passed, total + 1)
        print(f"{category} | {query} | rank={rank} | returned={len(matches)}")
    print(f"Knowledge eval (top 1, pass, total): {counts}; citation round trips: {citations}")
    assert counts == EXPECTED


def test_current_chunk_limits_and_document_boundaries(client):
    from app.services.knowledge import CHUNK_CHARS

    long_text = "起点" + "长" * CHUNK_CHARS + "终点"
    assert upload(client, "long.md", ("# 章节\n" + long_text + "\n\n术语甲\n\n术语乙").encode()).status_code == 201
    for term in ("起点", "终点"):
        response = client.get("/knowledge/search", params={"q": term})
        hit, = response.json()["matches"]
        assert hit["section"] == "章节" and hit["start_line"] <= 2 <= hit["end_line"]
        assert len(hit["text"]) <= CHUNK_CHARS
    assert client.get("/knowledge/search", params={"q": "术语甲术语乙"}).json()["matches"] == []


def test_agent_single_term_fallback_replays_missed_approval_without_broad_matches(client, tmp_path):
    for filename, content in DOCUMENTS.items():
        assert upload(client, filename, content.encode()).status_code == 201
    assert upload(client, "filenameonly.md", b"# Different evidence\nThis passage omits the file label.").status_code == 201
    broad = "\n".join(f"## Section {i}\nlogistics schedule" for i in range(4))
    assert upload(client, "operations.md", broad.encode()).status_code == 201
    old = upload(client, "obsolete.txt", b"deprecatedtoken").json()
    assert upload(client, "obsolete.txt", b"updated contents", document_id=old["id"], expected_version=1).status_code == 201
    session, other = (str(uuid4()), str(uuid4()))
    for sid in (session, other):
        assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                          "new_library_name": sid}).status_code == 200
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    access = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.put(access).status_code == 200

    def recall(query, fallback=True):
        response = client.get(access + "/search", params={"q": query, "fallback": fallback})
        assert response.status_code == 200, response.text
        return response.json()

    for query, term in (("线上授权 审批", "审批"), ("线上 权限 申请", "权限")):
        assert recall(query, False) == {"matches": []}
        assert client.get("/knowledge/search", params={"q": query}).json() == {"matches": []}
        result = recall(query)
        assert result["retrieval"] == {"mode": "single_term", "term": term}
        assert any(hit["section"] == "审批" and "两名管理员" in hit["text"] for hit in result["matches"])
    exact = recall("handshake timeout")
    assert exact["retrieval"] == {"mode": "exact"}
    assert exact["matches"] == recall("handshake timeout", False)["matches"]
    unrelated = recall("handshake certificate")
    assert unrelated["retrieval"] == {"mode": "single_term", "term": "handshake"}
    assert "certificate" not in unrelated["matches"][0]["text"].lower()
    for query in ("卫星遥测阈值", "凭据状态码", "filenameonly unknown", "logistics unknown", "deprecatedtoken unknown", "this unknown"):
        assert recall(query) == {"matches": [], "retrieval": {"mode": "empty"}}
    assert client.get(f"/knowledge/sessions/{other}/prompts/{request}/search",
                      params={"q": "线上授权 审批", "fallback": True}).status_code == 404


def test_opt_in_coverage_preserves_scope_citations_and_rollback(client, tmp_path, monkeypatch):
    from app import config

    monkeypatch.delenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", raising=False)
    query = "离职 生产账号 吊销 期限"
    for filename, body in (
        ("d-two.txt", "生产账号需要定期吊销。"),
        ("c-soft.txt", "离职时吊销生产账\n号。"),
        ("b-direct.txt", "离职时在当天吊销生产账号。"),
        ("a-direct.txt", "离职后的生产账号由值班员吊销。"),
        ("guide.txt", "The handbook records password rotation."),
    ):
        assert upload(client, filename, body.encode()).status_code == 201
    old = upload(client, "archived.txt", query.encode()).json()
    assert upload(client, "archived.txt", b"Current unrelated text.",
                  document_id=old["id"], expected_version=1).status_code == 201

    session, other = (str(uuid4()) for _ in range(2))
    for sid in (session, other):
        assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                          "new_library_name": sid}).status_code == 200
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    path = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.put(path).status_code == 200

    def search(q=query, fallback=True):
        return client.get(path + "/search", params={"q": q, "fallback": fallback, "language_hints": True})

    legacy = search().json()
    assert legacy["retrieval"] == {"mode": "single_term", "term": "离职"}
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "1")
    expected_modes = [("值班员", "exact"), ("值班员 生效日期", "single_term"), ("生效日期", "empty")]
    for q, expected in expected_modes:
        assert search(q).json()["retrieval"]["mode"] == expected
    response = search()
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    result = response.json()
    assert result["retrieval"] == {"mode": "multi_term_coverage"}
    assert result["language_hints"] == ["zh", "en"]
    assert [hit["filename"] for hit in result["matches"]] == ["a-direct.txt", "b-direct.txt", "c-soft.txt"]
    for hit in result["matches"]:
        assert hit["is_current"] and hit["version"] == 1
        assert client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}").json() == hit
    assert search(fallback=False).json() == {"matches": [], "language_hints": ["zh", "en"]}
    assert client.get("/knowledge/search", params={"q": query}).json() == {"matches": []}
    assert client.get(f"/knowledge/sessions/{other}/prompts/{request}/search",
                      params={"q": query, "fallback": True}).status_code == 404
    assert search(" ".join(f"word{i}" for i in range(13))).status_code == 422

    with monkeypatch.context() as old_sqlite:
        old_sqlite.setattr(config.sqlite3, "sqlite_version_info", (3, 34, 0))
        assert search().json() == legacy
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "0")
    assert search().json() == legacy


def optimized_prompt_search(client, tmp_path, monkeypatch):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "1")
    session = uuid4()
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    binding = {"workspace_root": str(tmp_path), "new_library_name": "Ranked Knowledge"}
    assert client.put(f"/session-library-bindings/{session}", json=binding).status_code == 200
    access = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.put(access).status_code == 200

    def search(query, **scope):
        response = client.get(access + "/search", params={"q": query, "fallback": True, **scope})
        assert response.status_code == 200, response.text
        return response.json()

    return search


def test_multi_term_prefers_complete_technical_phrase_then_scoped_rarity(client, tmp_path, monkeypatch):
    search = optimized_prompt_search(client, tmp_path, monkeypatch)
    scope = {"source_product": "postgresql", "source_release": "17"}
    documents = {
        "a-noise.txt": "key share conflict belongs to a different example for the update.",
        "z-phrase.txt": "The FOR KEY\nSHARE lock may conflict with another transaction.",
        "a-common.txt": "Recovery timeout is handled at the queue.",
        "b-common.txt": "The recovery timeout is documented separately.",
        "z-rare.txt": "Recovery with jasmine uses the incident handbook.",
    }
    for name, body in documents.items():
        assert upload(client, name, body.encode(), **scope).status_code == 201
    # The other release would make jasmine the common term if it participated in scoring.
    for index in range(4):
        assert upload(client, f"old-{index}.txt", b"Recovery with jasmine and timeout: nonexistent",
                      **{**scope, "source_release": "16"}).status_code == 201
    assert search("How does FOR KEY SHARE conflict", **scope)["matches"][0]["filename"] == "z-phrase.txt"
    assert search("Recovery timeout jasmine nonexistent", **scope)["matches"][0]["filename"] == "z-rare.txt"
    assert search("warm recovery timeout", **scope)["retrieval"] == {"mode": "multi_term_coverage"}


def test_go_heading_can_fill_one_slot_without_displacing_exact_or_single_keyword_matches(client, tmp_path, monkeypatch):
    search = optimized_prompt_search(client, tmp_path, monkeypatch)
    scope = {"source_product": "go", "source_release": "1.25"}
    body = b"# sql\n## type DB\nA handle to a pool of connections."
    assert upload(client, "go-1.25-sql.md", body, **scope).status_code == 201
    for index in range(4):
        assert upload(client, f"noise-{index}.txt", b"an unrelated mystery riddle", **scope).status_code == 201
    assert upload(client, "notes-sql.md", body).status_code == 201

    heading_only = search("What is *sql.DB?", **scope)
    heading, = heading_only["matches"]
    assert heading["filename"] == "go-1.25-sql.md"
    assert heading_only["retrieval"] == {"mode": "api_heading", "heading_citation_id": heading["citation_id"]}
    assert client.get("/knowledge/sources/" + heading["citation_id"].replace("/v", "/").replace("/c", "/")).json() == heading

    multi = search("mystery riddle sql.DB", **scope)
    assert multi["retrieval"] == {"mode": "multi_term_coverage", "heading_citation_id": heading["citation_id"]}
    assert [entry["filename"] for entry in multi["matches"]] == ["noise-0.txt", "noise-1.txt", heading["filename"]]

    assert upload(client, "literal.txt", b"sql.DB has a direct keyword match.", **scope).status_code == 201
    assert search("sql.DB direct keyword", **scope)["retrieval"] == {"mode": "exact"}
    assert search("sql.DB keyword unknown", **scope)["retrieval"] == {"mode": "single_term", "term": "keyword"}


def test_standalone_exact_go_api_reserves_one_slot_for_the_unique_definition(client, tmp_path, monkeypatch):
    search = optimized_prompt_search(client, tmp_path, monkeypatch)
    scope = {"source_product": "go", "source_release": "1.25"}
    definition = "# context\n## func Cause\nThe first cancellation of a context or its parent sets the cause."
    assert upload(client, "go-1.25-context.md", definition.encode(), **scope).status_code == 201
    for index in range(3):
        body = b"Use context.Cause in these examples."
        assert upload(client, f"example-{index}.txt", body, **scope).status_code == 201

    ordinary = search("context.Cause examples", **scope)
    assert ordinary["retrieval"] == {"mode": "exact"}
    standalone = search("context.Cause", **scope)
    assert standalone["matches"][:2] == ordinary["matches"][:2]
    assert standalone["matches"][2]["filename"] == "go-1.25-context.md"
    assert standalone["retrieval"] == {"mode": "exact", "heading_citation_id": standalone["matches"][2]["citation_id"]}

    assert upload(client, "alternate-context.md", definition.encode(), **scope).status_code == 201
    assert search("context.Cause", **scope) == ordinary


def test_go_heading_rejects_cross_release_ambiguity_and_archived_sources(client, tmp_path, monkeypatch):
    search = optimized_prompt_search(client, tmp_path, monkeypatch)
    scope = {"source_product": "go", "source_release": "1.25"}
    query = "What is sql.DB?"
    body = b"# sql\n## type DB\nA handle to a pool of connections."
    assert upload(client, "go-1.25-sql.md", body, **scope).status_code == 201
    old = upload(client, "go-1.24-sql.md", body, source_product="go", source_release="1.24").json()
    assert search(query)["matches"] == []
    assert len(search(query, **scope)["matches"]) == 1
    assert search(query, source_product="go", source_release="1.26")["source_scope"]["status"] == "missing"
    assert search("Compare sql.DB to sql.Tx", **scope)["matches"] == []
    assert upload(client, "go-1.24-sql.md", b"# SQL\n## type db\nOther reference", document_id=old["id"],
                  expected_version=1).status_code == 201
    assert search(query, source_product="go", source_release="1.24")["matches"] == []
    assert len(search(query)["matches"]) == 1
    assert upload(client, "alternate-sql.md", body, **scope).status_code == 201
    assert search(query, **scope)["matches"] == []


def test_go_method_heading_requires_exact_package_receiver_method_and_release(client, tmp_path, monkeypatch):
    search = optimized_prompt_search(client, tmp_path, monkeypatch)
    scope = {"source_product": "go", "source_release": "1.25"}
    body = ("# Package safe\n## func (*Pool) Begin\nThe pool starts a transaction.\n"
            "## func (Entry) Begin\nAn entry starts a stream.\n"
            "## func (*Pool) BeginContext\nUses a context parameter.")
    assert upload(client, "go-1.25-safe.md", body.encode(), **scope).status_code == 201
    assert upload(client, "go-1.24-safe.md", body.encode(), source_product="go", source_release="1.24").status_code == 201
    assert upload(client, "go-1.25-other.md", body.encode(), **scope).status_code == 201
    assert upload(client, "safe-personal.md", body.encode()).status_code == 201

    for name, section in (("safe.Pool.Begin", "func (*Pool) Begin"), ("safe.Entry.Begin", "func (Entry) Begin")):
        result = search(name, **scope)
        hit, = result["matches"]
        assert hit["section"].endswith(" / " + section)
        assert hit["filename"] == "go-1.25-safe.md"
        assert result["retrieval"] == {"mode": "api_heading", "heading_citation_id": hit["citation_id"]}
        assert search(name)["matches"] == []

    assert search("safe.Other.Begin", **scope)["matches"] == []
    assert search("safe.Pool.Begi", **scope)["matches"] == []
    assert search("safe.Pool.Begin safe.Entry.Begin", **scope)["matches"] == []
