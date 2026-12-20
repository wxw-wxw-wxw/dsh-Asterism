from uuid import uuid4

import pytest


@pytest.fixture
def library(client, tmp_path, monkeypatch):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", "0")
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    path = f"/knowledge/sessions/{sid}/prompts/{rid}"
    client.put(f"/session-library-bindings/{sid}", json={
        "workspace_root": str(tmp_path), "new_library_name": "Scoped technical lookup",
    }).raise_for_status()
    client.put(path).raise_for_status()

    def upload(name, body, product=None, release="17", **extra):
        labels = {"source_product": product, "source_release": release} if product else {}
        return client.post("/knowledge/documents", params={"filename": name, **labels, **extra},
                           content=body.encode(), headers={"Content-Type": "application/octet-stream"}).raise_for_status().json()

    for index in range(4):
        upload(f"a{index}.txt", "concurrent lock transaction", "go", "1.25")
        upload(f"b{index}.txt", "lock transaction", "postgresql", "16")
        upload(f"c{index}.txt", "lock transaction", "postgresql")
    upload("private.txt", "concurrent lock transaction")
    return path + "/search", upload


QUERY = {"q": "concurrent lock transaction ghost", "fallback": True, "coverage_product": "postgresql"}


def test_coverage_ranks_only_current_eligible_sources(client, library):
    path, upload = library
    previous = upload("replaced.txt", "concurrent lock transaction", "postgresql")
    upload("replaced.txt", "no longer relevant", "postgresql", document_id=previous["id"], expected_version=1)
    params = {**QUERY, "source_product": "postgresql", "source_release": "17"}
    result = client.get(path, params=params).raise_for_status().json()
    assert result["retrieval"] == {"mode": "multi_term_coverage"}
    assert [item["filename"] for item in result["matches"]] == ["c0.txt", "c1.txt", "c2.txt"]
    assert all(hit["source_release"] == "17" and hit["is_current"] for hit in result["matches"])
    assert client.get(path, params={**params, "coverage_product": "go"}).json()["matches"] == []
    absent = client.get(path, params={**params, "source_release": "20"}).json()
    assert absent["source_scope"]["status"] == "missing" and not absent["matches"]


def test_coverage_cannot_replace_nonempty_or_override_filters(client, library):
    path, upload = library
    upload("archive.txt", "rareendpoint")
    for q in ["rareendpoint", "rareendpoint lock transaction", "concurrent lock transaction"]:
        original = client.get(path, params={"q": q, "fallback": True}).json()
        assert original["matches"]
        assert client.get(path, params={**QUERY, "q": q}).json() == original
    for options in [{"fallback": False}, {"required_term": "nonexistent"}, {"q": "lock ghost"},
                    {"q": "lock transaction ghost", "required_term": "lock"}]:
        assert client.get(path, params={**QUERY, **options}).raise_for_status().json()["matches"] == []
    assert client.get(path, params={**QUERY, "coverage_product": "unknown"}).status_code == 422
    assert client.get(path, params={k: v for k, v in QUERY.items() if k != "coverage_product"}).json()["matches"] == []
    assert client.get(path.replace(path.split("/")[-3], str(uuid4())), params=QUERY).status_code == 404


def test_coverage_skips_legacy_sqlite(client, library, monkeypatch):
    path, _ = library
    monkeypatch.setattr("app.api.knowledge.sqlite3.sqlite_version_info", (3, 34, 1))
    assert client.get(path, params=QUERY).raise_for_status().json()["matches"] == []


@pytest.mark.parametrize("combined", ["0", "1"])
def test_unique_syntax_only_fills_unoccupied_positions(client, library, monkeypatch, combined):
    monkeypatch.setenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH", combined)
    path, upload = library
    syntax = "# Command\n## Synopsis\n\n```sql\n[ WITH relation ]\nUPDATE table SET column = value\n```"
    upload("plain-name.md", syntax, "postgresql")
    upload("previous-guide.md", syntax, "postgresql", "16")
    upload("example.md", "## Examples\n```sql\nUPDATE condition\n```", "postgresql")
    upload("description.md", "UPDATE syntax specialphrase", "postgresql")
    params = {"q": "UPDATE syntax specialphrase", "fallback": True, "source_product": "postgresql",
              "source_release": "17"}

    def lookup(**overrides):
        options = {**params, "sql_syntax": "fill", **overrides}
        if not options["sql_syntax"]:
            del options["sql_syntax"]
        return client.get(path, params=options).raise_for_status().json()

    baseline = lookup(sql_syntax=False)
    result = lookup()
    assert result["matches"][:-1] == baseline["matches"] and len(baseline["matches"]) == 1
    hit = result["matches"][-1]
    assert hit["filename"] == "plain-name.md" and hit["source_release"] == "17"
    assert result["retrieval"] == {"mode": "sql_syntax", "syntax_citation_id": hit["citation_id"],
                                    "original": baseline["retrieval"]}
    assert client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}").json() == hit
    for options in ({"required_term": "specialphrase"}, {"fallback": False}, {"q": "UPDATE"},
                    {"q": "UPDATE table"}, {"q": "SET syntax"}, {"source_release": "19"}):
        assert lookup(**options) == lookup(sql_syntax=False, **options)
    assert lookup(source_release="16")["matches"][0]["filename"] == "previous-guide.md"
    doc = upload("copy.md", syntax, "postgresql")
    assert lookup() == baseline
    upload("copy.md", "superseded", "postgresql", document_id=doc["id"], expected_version=1)
    assert lookup() == result


def test_syntax_ignores_unscoped_and_non_grammar_occurrences(client, library):
    path, upload = library
    upload("manual.md", "# 语法\n~~~sql\nGRANT role TO user\n~~~", "postgresql")
    upload("nested.md", "# Synopsis\n~~~sql\nUPDATE relation\nGRANT role\n~~~", "postgresql")
    upload("example.md", "# Synopsis\nGRANT example\n", "postgresql")
    # Four ordinary hits keep the existing rare-single-term fallback out of this test.
    upload("notes.md", "# Notes\nGRANT permission\n", "postgresql")
    params = {"q": "GRANT syntax test", "sql_syntax": "fill", "fallback": True}
    assert client.get(path, params=params).json()["matches"] == []
    result = client.get(path, params={**params, "source_product": "postgresql", "source_release": "17"}).json()
    assert [hit["filename"] for hit in result["matches"]] == ["manual.md"]


def test_reserve_syntax_enforces_literals_and_detects_multiple_commands(client, library):
    path, upload = library
    upload("manual.md", "# Synopsis\n```sql\nUPDATE relations SET value\n```", "postgresql")
    for i in range(3):
        upload(f"usage{i}.md", "SET value syntax UPDATE example", "postgresql")
    params = {"q": "SET value syntax UPDATE", "source_product": "postgresql", "source_release": "17",
              "required_term": ["SET value", "UPDATE"], "fallback": True}

    def run(**options):
        return client.get(path, params={**params, **options}).raise_for_status().json()

    baseline = run()
    reserve = run(sql_syntax="reserve")
    assert len(baseline["matches"]) == len(reserve["matches"]) == 3
    assert reserve["matches"][:2] == baseline["matches"][:2]
    assert reserve["matches"][-1]["filename"] == "manual.md"
    assert run(sql_syntax="fill") == baseline
    for term in ("example", "SET missing", "UPDAT"):
        assert run(sql_syntax="reserve", required_term=term) == run(required_term=term)
    upload("other.md", "# Synopsis\n```sql\nSET value UPDATE\n```", "postgresql")
    assert run(sql_syntax="reserve") == baseline
