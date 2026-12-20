from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select

from app.api import knowledge as knowledge_api
from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.services import knowledge_pdf


def pdf_fixture(*pages: str | None) -> bytes:
    """Minimal PDF with Helvetica text pages and drawing-only pages."""
    kids = " ".join(f"{4 + index * 2} 0 R" for index in range(len(pages)))
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               f"<< /Type /Pages /Count {len(pages)} /Kids [{kids}] >>".encode(),
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    for page in pages:
        objects.append((f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] /Contents {len(objects) + 2} 0 R "
                        "/Resources << /Font << /F1 3 0 R >> >> >>").encode())
        content = f"BT /F1 12 Tf 20 200 Td ({page}) Tj ET".encode() if page else b"0.2 g 20 40 100 100 re f"
        objects.append(f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"\nendstream")
    result = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(result))
        result += f"{number} 0 obj\n".encode() + obj + b"\nendobj\n"
    start = len(result)
    result += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    result += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    result += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode()
    return bytes(result)


def upload(client, filename: str, body: bytes, **params):
    return client.post("/knowledge/documents", params={"filename": filename, **params}, content=body,
                       headers={"Content-Type": "application/octet-stream"})


def search(client, query: str):
    response = client.get("/knowledge/search", params={"q": query})
    assert response.status_code == 200, response.text
    return response.json()["matches"]


@pytest.mark.parametrize("combined", ["0", "1"])
def test_prompt_release_scope_is_applied_before_keyword_ranking_and_fallback(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    for index in range(4):
        assert upload(client, f"old-{index}.txt", b"MERGE WHEN / mergeclue and other choices. \xe6\x97\xa7\xe7\x89\x88",
                      source_product="postgresql", source_release="16").status_code == 201
    unlabelled = upload(client, "unlabelled.txt", b"MERGE WHEN / mergeclue. Personalrunbook.").json()
    personal, = search(client, "personalrunbook")
    assert personal["document_id"] == unlabelled["id"] and personal["version"] == 1
    assert "source_release" not in personal
    preferred = upload(client, "target.txt", b"The MERGE WHEN clause uses the first match, mergeclue.",
                       source_product=" PG ", source_release="17").json()
    assert preferred["source_product"] == "postgresql"
    session_id, request_id = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    access = f"/knowledge/sessions/{session_id}/prompts/{request_id}"
    target = {"q": "MERGE WHEN", "source_product": "postgresql", "source_release": "17",
              "fallback": True, "language_hints": True}
    assert client.get(access + "/search", params=target).status_code == 404
    assert client.put(f"/session-library-bindings/{session_id}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Edition scope"}).status_code == 200
    assert client.put(access).status_code == 200

    for query, mode in [("MERGE WHEN", "exact"), ("mergeclue absent_filler", "single_term")]:
        response = client.get(access + "/search", params={**target, "q": query})
        assert response.status_code == 200, response.text
        found = response.json()
        hit, = found["matches"]
        assert (hit["document_id"], hit["source_release"], hit["version"]) == (preferred["id"], "17", 1)
        assert found["retrieval"]["mode"] == mode and found["language_hints"] == ["en"]
        assert found["source_scope"]["status"] == "present"
    absent = client.get(access + "/search", params={**target, "source_release": "18"}).json()
    assert absent["matches"] == [] and absent["source_scope"]["status"] == "missing"
    unmatched = client.get(access + "/search", params={**target, "q": "nowherebeacon"}).json()
    assert unmatched["matches"] == [] and unmatched["source_scope"]["status"] == "present"
    assert client.get(access + "/search", params={**target, "q": "personalrunbook"}).json()["matches"] == []
    assert upload(client, "bad.txt", b"Body", source_release="17").status_code == 422


@pytest.mark.parametrize("combined", ["0", "1"])
def test_prompt_search_recovers_only_unique_scoped_go_api_headings(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    body = b"# Package sync\n## type RWMutex\nReader-writer lock semantics.\n## func (*RWMutex) RLock\nWait for the writer."
    for release in ("1.24", "1.25"):
        assert upload(client, f"go-{release}-sync.md", body, source_product="go", source_release=release).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Definition scope"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200
    scope = {"source_product": "go", "source_release": "1.25"}

    def scoped(query, **options):
        reply = client.get(prompt + "/search", params={"q": query, "fallback": True, **scope, **options})
        reply.raise_for_status()
        return reply.json()

    for symbol, statement in (("sync.RWMutex", "Reader-writer lock semantics."), ("sync.RWMutex.RLock", "Wait for the writer."),
                              ("ｓｙｎｃ．ＲＷＭｕｔｅｘ", "Reader-writer lock semantics."),
                              ("ｓｙｎｃ．ＲＷＭｕｔｅｘ．ＲＬｏｃｋ", "Wait for the writer.")):
        expected = scoped(symbol)
        hit, = expected["matches"]
        assert hit["filename"] == "go-1.25-sync.md" and statement in hit["text"]
        assert expected["retrieval"] == {"mode": "api_heading", "heading_citation_id": hit["citation_id"]}
        assert all(scoped(query) == expected for query in (
            f"{symbol}()", f"`{symbol}（）`。", f"`{symbol}`.", f"{symbol}().",
            symbol.lower(), f"`{symbol.lower()}（）`。",
        ))
        path = f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}"
        assert client.get(path).json() == hit
    assert scoped("sync.RWMutex", source_release="1.26")["source_scope"]["status"] == "missing"
    assert scoped("What does sync.RWMutex do?")["retrieval"]["mode"] == ("api_heading" if combined == "1" else "empty")
    assert search(client, "sync.RWMutex") == []
    assert search(client, "sync.RWMutex.RLock().") == []
    assert scoped("sync.Missing().")["matches"] == []
    assert scoped("sync.RWMutex", required_term="sync")["retrieval"]["mode"] == "api_heading"
    assert scoped("sync.RWMutex", required_term="unpublished")["matches"] == []
    assert client.get(prompt + "/search", params={"q": "sync.rwmutex", "fallback": True}).json()["matches"] == []
    assert scoped("sync.RWMutex.. ")["matches"] == []
    if combined == "0":
        assert scoped("sync.RWMutex.RLock(argument)")["matches"] == []
    assert upload(client, "alternate-sync.md", b"# Package sync\n## func (*RWMutex) Rlock\nDifferent case.",
                  source_product="go", source_release="1.25").status_code == 201
    assert scoped("sync.rwmutex.rlock")["matches"] == []
    assert scoped("sync.RWMutex.RLock")["retrieval"]["mode"] == "api_heading"
    assert upload(client, "duplicate-sync.md", body, source_product="go", source_release="1.25").status_code == 201
    assert scoped("sync.RWMutex")["matches"] == []
    assert scoped("`sync.RWMutex()`.")["matches"] == []


def test_prompt_go_definition_uses_receiver_and_preserves_version_and_existing_results(client, tmp_path):
    sync = b"# sync\n## type Once\nPerform an action once.\n## func (*Once) Do\nThe same function is never retried.\n## func (*WaitGroup) Done\nReduce the counter."
    sql = b"# sql\n## func (*DB) SetMaxIdleConns\nThe default is two."
    assert upload(client, "go-1.25-sync.md", sync, source_product="go", source_release="1.25").status_code == 201
    assert upload(client, "go-1.25-database-sql.md", sql, source_product="go", source_release="1.25").status_code == 201
    assert upload(client, "go-1.25-context.md", b"# context\n## type Context\nA cancellation signal.",
                  source_product="go", source_release="1.25").status_code == 201
    for index in range(4):
        assert upload(client, f"notes-{index}.md", b"# Notes\nDo not panic.").status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Go definitions"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def lookup(query, **options):
        return client.get(prompt + "/search", params={"q": query, "fallback": True, **options}).raise_for_status().json()

    assert lookup("sync.Once Do panic")["matches"] == []
    match = lookup("sync.Once Do panic", go_context="sync.Once.Do")
    definition = match["matches"][-1]
    assert definition["section"].endswith("func (*Once) Do")
    assert match["retrieval"]["heading_citation_id"] == definition["citation_id"]
    assert len(match["matches"]) <= 3
    assert lookup("context Done channel", go_context="context") == lookup("context Done channel")
    assert lookup("Done", go_context="") == lookup("Done")
    assert lookup("MaxIdleConns", go_context="database/sql SetMaxIdleConns")["matches"][-1]["filename"] == "go-1.25-database-sql.md"
    assert lookup("sync.Once Do panic", required_term="private-key", go_context="sync.Once.Do")["matches"] == []

    assert upload(client, "go-1.24-sync.md", sync, source_product="go", source_release="1.24").status_code == 201
    assert lookup("sync.Once Do panic", go_context="sync.Once.Do") == lookup("sync.Once Do panic")
    scoped = lookup("sync.Once Do panic", source_product="go", source_release="1.25", go_context="sync.Once.Do")
    assert scoped["matches"][-1]["citation_id"] == definition["citation_id"]


def test_combined_search_uses_exact_path_for_single_terms_without_changing_receipts(client, tmp_path, monkeypatch):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "1")
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Single terms"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200
    scope = {"source_product": "go", "source_release": "1.25"}
    assert upload(client, "go-1.25-fixture.txt", "release candidate\n石英\n晶体\nquartzmarker".encode(), **scope).status_code == 201
    params = {"fallback": True, "language_hints": True, **scope}
    queries = ["release-candidate", "石英晶体", "ＱＵＡＲＴＺＭＡＲＫＥＲ", "missingword", "quartzmarker QUARTZMARKER"]

    def read(query):
        reply = client.get(prompt + "/search", params={**params, "q": query})
        reply.raise_for_status()
        return reply.json()

    with monkeypatch.context() as old:
        old.setattr(knowledge_api, "needs_combined_keyword_search", lambda _query: True)
        expected = [read(query) for query in queries]
    assert [row["retrieval"]["mode"] for row in expected] == ["exact", "exact", "exact", "empty", "exact"]

    def unexpected(*_args):
        pytest.fail("Single-term lookup should not build the combined ranking")

    monkeypatch.setattr(knowledge_api, "sqlite_combined_keyword_search", unexpected)
    assert [read(query) for query in queries] == expected


@pytest.mark.parametrize(("query", "product", "fixtures", "expected"), [
    ("context cause 取消原因", "go", [
        (f"overview-{index}-context.md", "# Overview\nContext and Cause are mentioned here.") for index in range(4)
    ] + [("reference-context.md", "# Package context\n## func Cause\nCause returns the reason the context was canceled.")],
     "reference-context.md"),
    ("SKIP LOCKED 锁定行 立即报错", "postgresql", [
        (f"outline-{index}.md", "# Synopsis\nSELECT supports SKIP LOCKED.") for index in range(4)
    ] + [("semantics.md", "# Row locking\nSKIP\nLOCKED skips held rows. SKIP LOCKED avoids waiting.")], "semantics.md"),
])
def test_combined_partial_search_prioritizes_direct_reference_evidence(
    client, tmp_path, monkeypatch, query, product, fixtures, expected,
):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "1")
    for filename, body in fixtures:
        assert upload(client, filename, body.encode(), source_product=product, source_release="17").status_code == 201
    assert upload(client, f"old-{expected}", fixtures[-1][1].encode(), source_product=product,
                  source_release="16").status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Reference evidence"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def read():
        response = client.get(prompt + "/search", params={"q": query, "fallback": True,
                              "source_product": product, "source_release": "17"})
        response.raise_for_status()
        return response.json()

    current_rank_fn = knowledge_api.sqlite_combined_keyword_search
    with monkeypatch.context() as baseline:
        baseline.setattr(knowledge_api, "sqlite_combined_keyword_search",
                         lambda *args: current_rank_fn(*args, precision_ranking=False))
        assert expected not in [hit["filename"] for hit in read()["matches"]]
    result = read()
    assert result["retrieval"]["mode"] == "multi_term_coverage"
    assert len(result["matches"]) == 3
    assert {hit["source_release"] for hit in result["matches"]} == {"17"}
    hit = result["matches"][0]
    assert hit["filename"] == expected
    assert client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}").json() == hit


@pytest.mark.parametrize("combined", ["0", "1"])
def test_exact_search_prefers_spelled_out_go_heading_only_on_ties(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    source = {"source_product": "go", "source_release": "1.25"}
    body = (b"# Overview\nA context WithDeadlineCause example demonstrates a cause when the deadline expires.\n"
            b"## func WithDeadlineCause\nWithDeadlineCause records a cause once the context reaches its deadline.")
    assert upload(client, "go-1.25-context.md", body, **source).status_code == 201
    assert upload(client, "go-1.24-context.md", body, **{**source, "source_release": "1.24"}).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Go declaration ordering"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def lookup(query):
        response = client.get(prompt + "/search", params={"q": query, "fallback": True, **source})
        response.raise_for_status()
        assert response.json()["retrieval"] == {"mode": "exact"}
        hits = response.json()["matches"]
        assert len(hits) == 2 and all(hit["source_release"] == "1.25" for hit in hits)
        return hits

    heading, overview = lookup("WithDeadlineCause cause context deadline")
    assert heading["section"].endswith("func WithDeadlineCause") and overview["section"] == "Overview"
    assert search(client, "WithDeadlineCause cause context deadline")[0]["section"] == "Overview"
    assert lookup("withdeadlinecause cause context deadline") == [overview, heading]
    assert lookup("context WithDeadlineCause") == [overview, heading]
    assert client.get(f"/knowledge/sources/{heading['document_id']}/{heading['version']}/{heading['chunk']}").json() == heading


def test_bare_go_symbol_prefers_only_unique_declaration_in_selected_release(client, tmp_path):
    source = {"source_product": "go", "source_release": "1.25"}
    body = (b"# Guide\n## Index\nWithLease is an option.\n## Example\nWithLease can be used here.\n"
            b"## Notes\nWithLease also appears in examples.\n## func WithLease\nWithLease binds a lease to a context.")
    upload_result = upload(client, "go-1.25-leases.md", body, **source)
    assert upload_result.status_code == 201
    document_id = upload_result.json()["id"]
    assert upload(client, "go-1.24-leases.md", body, **{**source, "source_release": "1.24"}).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Go API lookup"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def lookup(query, scope=source):
        response = client.get(prompt + "/search", params={"q": query, "fallback": True, **scope})
        response.raise_for_status()
        return response.json()

    result = lookup("WithLease")
    assert len(result["matches"]) == 3
    hit = result["matches"][0]
    assert hit["section"].endswith("func WithLease") and hit["source_release"] == "1.25"
    assert result["retrieval"] == {"mode": "exact"}
    assert client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}").json() == hit
    assert all(not item["section"].endswith("func WithLease") for item in lookup("withlease")["matches"])
    assert lookup("WithLease", {})["retrieval"] == {"mode": "exact"}
    assert lookup("UnknownLease")["matches"] == []
    assert lookup("leases.WithLease")["retrieval"]["mode"] == "api_heading"
    assert upload(client, "go-1.25-leases.md", body + b"\n## func WithLease\nAlternate definition.",
                  document_id=document_id, expected_version=1, **source).status_code == 201
    assert lookup("WithLease")["matches"][0]["section"].endswith("Index")
    assert lookup("leases.WithLease")["matches"] == []
    assert upload(client, "go-1.25-other-leases.md", body, **source).status_code == 201
    assert lookup("WithLease")["retrieval"] == {"mode": "exact"}


@pytest.mark.parametrize("combined", ["0", "1"])
def test_exact_section_title_requires_one_markdown_heading_in_selected_edition(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    source = {"source_product": "postgresql", "source_release": "17"}
    body = (b"# Guide\n## Index\nRead Lock Order here.\n## Glossary\nLock Order is covered.\n"
            b"## Examples\nThese examples relate to Lock Order.\n## 13.2.3. Lock Order #\nLock entities consistently.")
    doc = upload(client, "postgresql-17-guide.md", body, **source).json()
    assert upload(client, "postgresql-16-guide.md", body, **{**source, "source_release": "16"}).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Section title navigation"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def lookup(query, scope=source):
        response = client.get(prompt + "/search", params={"q": query, "fallback": True, **scope})
        response.raise_for_status()
        return response.json()

    result = lookup("lock order")
    assert len(result["matches"]) == 3
    hit = result["matches"][0]
    assert hit["section"].endswith("13.2.3. Lock Order") and hit["source_release"] == "17"
    assert result["retrieval"] == {"mode": "exact"}
    assert client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}").json() == hit
    assert lookup("lock order", {})["retrieval"] == {"mode": "exact"}
    assert search(client, "lock order")[0]["section"].endswith("Index")
    assert upload(client, "postgresql-17-guide.md", body + b"\n## 13.2.3. Lock Order #\nAnother section body.",
                  document_id=doc["id"], expected_version=1, **source).status_code == 201
    assert lookup("lock order")["retrieval"] == {"mode": "exact"}


@pytest.mark.parametrize("combined", ["0", "1"])
def test_prompt_keyword_required_terms_filter_before_ranking(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    edition = {"source_product": "postgresql", "source_release": "17"}
    for filename, body, labels in (
        ("ridgequartz-runbook.md", b"Flow recovery uses LATCH_LIMIT.", edition),
        ("ridgequartzbackup.md", b"RidgequartzBackup flow recovery uses LATCH_LIMIT.", edition),
        ("general.md", b"Flow recovery uses LATCH_LIMIT.", edition),
        ("ridgequartz-other.md", b"Flow recovery uses CACHE_LIMIT.", edition),
        ("ridgequartz-old.md", b"Flow recovery uses LATCH_LIMIT and LEGACY_ONLY.", {**edition, "source_release": "16"}),
        ("wrapped-layout.txt", "reportmarker Window\nAzure and 石青\n开关。".encode(), edition),
        ("split-paragraphs.txt", "reportmarker Window\n\nAzure and 石青\n \n开关。".encode(), edition),
    ):
        assert upload(client, filename, body, **labels).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Literal evidence"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200
    route = prompt + "/search"

    def lookup(query, terms):
        reply = client.get(route, params={"q": query, "required_term": terms, "fallback": True, **edition})
        reply.raise_for_status()
        return reply.json()

    for query in ("flow recovery", "flow recovery nonexistentword"):
        hit, = lookup(query, ["RIDGEQUARTZ", "latch_limit"])["matches"]
        assert hit["filename"] == "ridgequartz-runbook.md" and hit["source_release"] == "17"
    assert lookup("flow recovery", ["ridgequartz", "legacy_only"])["matches"] == []
    assert lookup("flow recovery", ["ridgequartzback"])["matches"] == []
    layout = {term: sorted(hit["filename"] for hit in lookup("reportmarker", [term])["matches"])
              for term in ("Window Azure", "石青开关")}
    assert layout == {"Window Azure": ["wrapped-layout.txt"], "石青开关": ["wrapped-layout.txt"]}
    for params in ({"required_term": "   "}, {"required_term": ["a", "b", "c", "d"]},
                   {"required_term": "ridgequartz", "mode": "vector"}):
        assert client.get(route, params={"q": "flow recovery", **params}).status_code == 422


@pytest.mark.parametrize("combined", ["0", "1"])
def test_prompt_keyword_recovers_formatted_lists_without_overwriting_literal_hits(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    edition = {"source_product": "postgresql", "source_release": "17"}
    for filename, body, labels in (
        ("silver-runbook.txt", b"The quartswitch recovery threshold stays at 13 seconds.", edition),
        ("code-spelling.txt", b"Type shownvalue with `guardedsigil` before restart.", edition),
        ("quartswitch-index.txt", b"Index: quartswitch, FAQ.", edition),
        ("literal-expressions.txt", b"Use metal, crest, seal in this order. Type align(left, right).", edition),
        ("plain-materials.txt", b"The metal crest seal is stored in the case.", edition),
        ("polling-guide.md", b"# Polling\nPolling recovery waits until the worker exits.", edition),
        ("go-stone-1.25.md", b"# Package stone\n## func Shift\nShift changes the direction.",
         {"source_product": "go", "source_release": "1.25"}),
        ("silver-previous.txt", b"The quartswitch recovery threshold was 8 seconds.", {**edition, "source_release": "16"}),
    ):
        assert upload(client, filename, body, **labels).status_code == 201
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Formatted queries"}).status_code == 200
    prompt = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(prompt).status_code == 200

    def lookup(query, scope=edition, **params):
        reply = client.get(prompt + "/search", params={"q": query, "fallback": True, **scope, **params})
        reply.raise_for_status()
        return reply.json()

    plain = lookup("quartswitch recovery threshold")
    assert [hit["filename"] for hit in plain["matches"]] == ["silver-runbook.txt"]
    for formatted in ("`quartswitch recovery threshold`", "quartswitch, recovery, threshold", "quartswitch、recovery、threshold",
                      "quartswitch，recovery，threshold"):
        assert lookup(formatted) == plain
        assert lookup(formatted, required_term="missing-silver")["matches"] == []
    assert lookup("quartswitch,recovery,threshold")["matches"] == []
    for formatted, unwrapped in (
        ("`quartswitch` `recovery` `threshold`", "quartswitch recovery threshold"),
        ("pg `recovery threshold`", "pg recovery threshold"),
    ):
        assert lookup(formatted) == lookup(unwrapped)
        assert lookup(formatted, required_term="missing-silver")["matches"] == []
    before = lookup("quartswitch `recovery threshold`")
    assert before["retrieval"]["mode"] == "single_term"
    assert {hit["filename"] for hit in before["matches"]} == {"quartswitch-index.txt", "silver-runbook.txt"}
    hit, = lookup("shownvalue `guardedsigil`")["matches"]
    assert hit["filename"] == "code-spelling.txt"
    assert lookup("``quartswitch`` `recovery` `threshold`")["matches"] == []
    assert lookup("quartswitch、recovery、threshold", fallback=False)["matches"] == []
    for literal in ("metal, crest, seal", "align(left, right)", "align(left， right)"):
        hit, = lookup(literal)["matches"]
        assert hit["filename"] == "literal-expressions.txt"
    assert lookup("1, 200")["matches"] == []
    assert search(client, "quartswitch、recovery、threshold") == []
    if combined == "1":
        mixed = lookup("polling recovery stone.Shift context", scope={})
        assert mixed["retrieval"]["mode"] == "multi_term_coverage"
        assert {hit["filename"] for hit in mixed["matches"]} == {"polling-guide.md", "go-stone-1.25.md"}
        assert lookup("polling、recovery、stone.Shift、context", scope={}) == mixed


def test_edition_labels_belong_to_the_immutable_upload_revision(client):
    original = upload(client, "guide.txt", b"Citation body.", source_product="go", source_release="1.25").json()
    identifier = original["id"]
    current = upload(client, "guide.txt", b"Citation body.", document_id=identifier, expected_version=1,
                     source_product="go", source_release="1.26")
    assert current.status_code == 201 and current.json()["current_version"] == 2
    assert client.get(f"/knowledge/sources/{identifier}/1/1").json()["source_release"] == "1.25"
    assert client.get(f"/knowledge/sources/{identifier}/2/1").json()["source_release"] == "1.26"
    hit, = search(client, "Citation body")
    assert (hit["version"], hit["source_release"]) == (2, "1.26")
    assert upload(client, "guide.txt", b"Citation body.", document_id=identifier, expected_version=2,
                  source_product="go", source_release="1.26", clear_source_label=True).status_code == 422
    cleared = upload(client, "guide.txt", b"Citation body.", document_id=identifier, expected_version=2, clear_source_label=True)
    assert cleared.status_code == 201 and cleared.json()["current_version"] == 3
    assert "source_release" not in cleared.json()
    assert client.get(f"/knowledge/sources/{identifier}/2/1").json()["source_release"] == "1.26"
    hit, = search(client, "Citation body")
    assert hit["version"] == 3 and "source_release" not in hit
    assert upload(client, "guide.txt", b"Citation body.", document_id=identifier, expected_version=2,
                  clear_source_label=True).json()["current_version"] == 3


@pytest.mark.parametrize("combined", ["0", "1"])
def test_prompt_keyword_navigation_filter_is_opt_in_and_does_not_backfill(client, tmp_path, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    monkeypatch.delenv("MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER", raising=False)

    def header(name, title):
        return f"# {name}\n\nSource: https://example.test/{name}\n\n| {title}\n| Prev | Up | Manual | Home | Next\n"

    labels = {"source_product": "postgresql", "source_release": "17"}
    for index in range(3):
        name = f"page-{index}"
        title = "Dispatch queue onlykeyword" if index == 0 else "Dispatch queue"
        assert upload(client, f"{name}.md", header(name, title).encode(), **labels).status_code == 201
    mixed = header("manual", "Worker manual") + "The dispatch procedure keeps the queue live. The onlykeyword appears in prose."
    assert upload(client, "manual.md", mixed.encode(), **labels).status_code == 201
    assert upload(client, "notes.md", b"The onlykeyword appears in the notes.", **labels).status_code == 201
    assert upload(client, "older.txt", b"Dispatch queue reference.", **{**labels, "source_release": "16"}).status_code == 201
    session, request = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    access = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.put(f"/session-library-bindings/{session}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Navigation filter"}).status_code == 200
    assert client.put(access).status_code == 200

    def scoped(q, release="17", **overrides):
        params = {**labels, "source_release": release, "q": q, "fallback": True, "language_hints": True, **overrides}
        response = client.get(access + "/search", params=params)
        assert response.status_code == 200, response.text
        return response.json()

    original = scoped("dispatch queue")
    assert {hit["filename"] for hit in original["matches"]} == {"page-0.md", "page-1.md", "page-2.md"}
    partial = scoped("onlykeyword")
    assert len(partial["matches"]) == 3
    panel = search(client, "dispatch queue")

    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER", "1")
    assert scoped("dispatch queue") == {**original, "matches": [], "retrieval": {"mode": "empty"}}
    assert scoped("dispatch queue", fallback=False)["matches"] == []
    returned = scoped("onlykeyword")
    assert returned == {**partial, "matches": [hit for hit in partial["matches"] if hit["filename"] != "page-0.md"]}
    assert {hit["filename"] for hit in returned["matches"]} == {"manual.md", "notes.md"}
    old, = scoped("dispatch queue", "16")["matches"]
    assert old["filename"] == "older.txt"
    assert scoped("dispatch queue", "18")["source_scope"]["status"] == "missing"
    assert search(client, "dispatch queue") == panel
    for hit in original["matches"]:
        locator = f"{hit['document_id']}/{hit['version']}/{hit['chunk']}"
        assert client.get(f"/knowledge/sources/{locator}").json() == hit


def test_knowledge_panel_screens_source_editions_before_keyword_search(client):
    for release in ("16", "17"):
        assert upload(client, f"manual-{release}.txt", b"Shared reference", source_product="pg", source_release=release).status_code == 201
    assert upload(client, "notes.txt", b"Shared reference").status_code == 201
    assert len(search(client, "reference")) == 3

    params = {"q": "reference", "source_product": "PG", "source_release": "17"}
    response = client.get("/knowledge/search", params=params)
    assert response.status_code == 200, response.text
    hit, = response.json()["matches"]
    assert (hit["filename"], hit["source_release"]) == ("manual-17.txt", "17")
    assert response.json()["source_scope"] == {"source_product": "postgresql", "source_release": "17", "status": "present"}
    assert client.get("/knowledge/search", params={**params, "q": "unrelated"}).json()["source_scope"]["status"] == "present"
    absent = client.get("/knowledge/search", params={**params, "source_release": "18"}).json()
    assert absent["matches"] == [] and absent["source_scope"]["status"] == "missing"
    assert client.get("/knowledge/search", params={"q": "reference", "source_release": "17"}).status_code == 422


def test_import_replace_and_delete_preserve_exact_version_citations(client, db_session):
    original = b"# Guide\r\n## Access\r\n\\literal approval threshold\r\n```\r\n# example header\r\n```\r\n## Other\r\nAnother paragraph."
    first = upload(client, "Guide.md", original)
    assert first.status_code == 201, first.text
    document = first.json()
    assert upload(client, "Guide.md", original).status_code == 200
    assert upload(client, "Guide.md", b"same name, new text").status_code == 409
    hit, = search(client, "ＡＰＰＲＯＶＡＬ threshold")
    assert hit["section"] == "Guide / Access" and (hit["start_line"], hit["end_line"]) == (2, 6)
    old = f"/knowledge/sources/{document['id']}/1/{hit['chunk']}"
    assert client.get(old).json() == hit
    latest = upload(client, "Guide.md", b"# Guide\nRevised timeout is twenty seconds", document_id=document["id"], expected_version=1)
    assert latest.status_code == 201, latest.text
    assert latest.json()["current_version"] == 2
    assert upload(client, "Guide.md", b"out of date", document_id=document["id"], expected_version=1).status_code == 409
    assert search(client, "approval") == []
    assert client.get(old).json()["is_current"] is False
    downloaded = client.get(f"/knowledge/documents/{document['id']}/original?version=1")
    assert downloaded.content == original and downloaded.headers["content-disposition"].startswith("attachment;")
    assert client.delete(f"/knowledge/documents/{document['id']}?expected_version=1").status_code == 409
    assert client.delete(f"/knowledge/documents/{document['id']}?expected_version=2").status_code == 204
    assert client.get(old).status_code == 404
    for table in (KnowledgeDocument, KnowledgeVersion, KnowledgeChunk):
        assert db_session.scalar(select(func.count()).select_from(table)) == 0


def test_knowledge_source_location_resolves_only_unique_exact_revisions_and_chunks(client):
    route = "/knowledge/sources/by-location"
    filename = "Café notes.md"
    original = upload(client, filename, "# First\nOld evidence\n## Other\nOther context".encode()).json()
    params = {"filename": "Cafe\u0301 notes.md", "start_line": 2}
    response = client.get(route, params=params)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    hit = response.json()
    assert hit["text"] == "# First\nOld evidence"
    assert hit == client.get("/knowledge/sources/" + hit["citation_id"].replace("/v", "/").replace("/c", "/")).json()
    assert client.get(route, params={**params, "end_line": 4}).status_code == 404
    assert client.get(route, params={**params, "filename": "café notes.md"}).status_code == 404
    for bad in ({"end_line": 1}, {"version": 0}, {"filename": "folder/notes.md"}, {"filename": "notes.pdf"}):
        assert client.get(route, params={**params, **bad}).status_code == 422

    assert upload(client, filename, b"Short revised document", document_id=original["id"], expected_version=1).status_code == 201
    assert client.get(route, params=params).status_code == 409  # Even when only the historical revision covers line 2.
    historical = client.get(route, params={**params, "version": 1}).json()
    assert historical == {**hit, "is_current": False}
    assert client.get(route, params={**params, "version": 2}).status_code == 404
    assert client.delete(f"/knowledge/documents/{original['id']}?expected_version=2").status_code == 204
    assert client.get(route, params={**params, "version": 1}).status_code == 404


def test_knowledge_source_location_rejects_fragment_and_filename_collisions(client):
    assert upload(client, "long.txt", b"a" * 2500).status_code == 201
    response = client.get("/knowledge/sources/by-location", params={"filename": "long.txt", "start_line": 1})
    assert response.status_code == 409
    assert response.json() == {"detail": "Source location is ambiguous."}

    for name in ("first.md", "second.md"):
        created = upload(client, name, b"Original document").json()
        assert upload(client, "Shared.md", b"Revised document", document_id=created["id"], expected_version=1).status_code == 201
    collision = client.get("/knowledge/sources/by-location", params={"filename": "Shared.md", "start_line": 1, "version": 2})
    assert collision.status_code == 409


def test_pdf_direct_and_one_batch_vision_keep_page_positions(client, monkeypatch):
    calls = []
    monkeypatch.setattr(knowledge_pdf, "deepseek_key", lambda: "synthetic-key")

    def vision(url, **kwargs):
        calls.append(kwargs["json"])
        assert url == "https://api.deepseek.com/chat/completions"
        return httpx.Response(200, request=httpx.Request("POST", url), json={"choices": [{"finish_reason": "stop",
            "message": {"content": '{"pages":[{"page":2,"text":"黄铜手册扫描"},{"page":4,"text":"scan conclusion"}]}'}}]})

    monkeypatch.setattr(knowledge_pdf.httpx, "post", vision)
    direct = upload(client, "Go-1.25-Direct.pdf", pdf_fixture("local alpha", "local beta"),
                    source_product="go", source_release="1.25")
    assert direct.status_code == 201
    assert direct.json()["source_release"] == "1.25"
    assert calls == []
    body = pdf_fixture("Direct opening", None, "local extraction", None)
    response = upload(client, "Mixed.pdf", body)
    assert response.status_code == 201, response.text
    assert upload(client, "Mixed.pdf", body).status_code == 200
    request, = calls
    blocks = request["messages"][0]["content"]
    assert [block["text"] for block in blocks if block["type"] == "text"][1:] == ["PDF page 2", "PDF page 4"]
    assert sum(block["type"] == "image_url" and block["image_url"]["url"].startswith("data:image/png;base64,iVBOR") for block in blocks) == 2
    for term, page, extraction in [("黄铜手册", 2, "vision"), ("local extraction", 3, "text"), ("scan conclusion", 4, "vision")]:
        hit, = search(client, term)
        assert (hit["page"], hit["extraction"]) == (page, extraction)
        assert "source_release" not in hit
    scoped = {"source_product": "go", "source_release": "1.25", "q": "local"}
    hits = client.get("/knowledge/search", params=scoped).json()["matches"]
    assert sorted((hit["filename"], hit["page"], hit["source_release"]) for hit in hits) == [
        ("Go-1.25-Direct.pdf", 1, "1.25"), ("Go-1.25-Direct.pdf", 2, "1.25")]


def test_failed_pdf_needed_vision_leaves_no_partial_version(client, monkeypatch):
    first = upload(client, "Guide.pdf", pdf_fixture("Approved text"))
    assert first.status_code == 201, first.text
    document = first.json()
    body = pdf_fixture("Uncommitted text", None)
    monkeypatch.setattr(knowledge_pdf, "deepseek_key", lambda: "")
    assert upload(client, "Guide.pdf", body, document_id=document["id"], expected_version=1).json()["detail"] == "pdf-vision-key-required"
    monkeypatch.setattr(knowledge_pdf, "deepseek_key", lambda: "synthetic-key")

    def incomplete(url, **kwargs):
        return httpx.Response(200, request=httpx.Request("POST", url), json={"choices": [{"finish_reason": "stop",
            "message": {"content": '{"pages":[{"page":1,"text":"wrong page"}]}'}}]})

    monkeypatch.setattr(knowledge_pdf.httpx, "post", incomplete)
    assert upload(client, "Guide.pdf", body, document_id=document["id"], expected_version=1).status_code == 502
    assert search(client, "Approved")[0]["version"] == 1
    assert search(client, "Uncommitted") == []
    assert upload(client, "Broken.pdf", b"%PDF-but-invalid").json()["detail"] == "invalid-pdf"
    assert len(client.get("/knowledge/documents").json()["documents"]) == 1


def test_agent_search_requires_the_selected_session_prompt(client, tmp_path):
    session, other = [str(uuid4()) for _ in range(2)]
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    for sid in (session, other):
        assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                          "new_library_name": sid}).status_code == 200
    assert upload(client, "scope.txt", b"sentinel evidence for the agent").status_code == 201
    prompt = f"/knowledge/sessions/{session}/prompts/{request}"
    assert client.get(prompt + "/search?q=sentinel").status_code == 404
    assert client.put(prompt).json() == client.put(prompt).json()
    hit, = client.get(prompt + "/search?q=sentinel").json()["matches"]
    assert hit["citation_id"] == f"{hit['document_id']}/v1/c1"
    assert client.get(f"/knowledge/sessions/{other}/prompts/{request}/search?q=sentinel").status_code == 404


def test_document_language_hints_are_scoped_and_current(client, tmp_path):
    sid = str(uuid4())
    request = "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Hint test"}).status_code == 200
    access = f"/knowledge/sessions/{sid}/prompts/{request}"
    params = {"q": "missing term", "fallback": True, "language_hints": True}
    assert client.get(access + "/search", params=params).status_code == 404
    assert client.put(access).status_code == 200
    document = upload(client, "old.zh.md", "旧版中文原文".encode()).json()
    assert client.get(access + "/search", params=params).json()["language_hints"] == ["zh"]
    assert upload(client, "old.zh.md", b"English searchable text", document_id=document["id"], expected_version=1).status_code == 201
    assert client.get(access + "/search", params=params).json()["language_hints"] == ["en"]
    assert upload(client, "active.md", "离职账号四小时内吊销".encode()).status_code == 201
    assert client.get(access + "/search", params=params).json()["language_hints"] == ["zh", "en"]
    assert "language_hints" not in client.get(access + "/search", params={"q": "missing"}).json()
