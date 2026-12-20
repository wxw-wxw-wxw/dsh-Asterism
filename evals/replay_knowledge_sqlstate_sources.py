"""Separate SQLSTATE source coverage from ranking failures in an isolated library."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from sqlalchemy import false

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.schemas.retrieval import normalized
from app.services.knowledge import fallback_term_candidate
from app.services.knowledge_keyword_search import text_term_flags


SOURCE_URL = "https://www.postgresql.org/docs/17/mvcc-serialization-failure-handling.html"
FILENAME = "postgresql-17-sqlstate-notes.md"
SCOPE = {"source_product": "postgresql", "source_release": "17"}
NOTES = {
    "40001": "PostgreSQL SQLSTATE 40001 (serialization_failure) can occur under Serializable or Repeatable Read. "
             "Repeat the whole transaction and rerun the application logic that chooses its statements and values.",
    "40P01": "PostgreSQL SQLSTATE 40P01 (deadlock_detected) identifies a deadlock. Retrying may be appropriate.",
    "23505": "PostgreSQL SQLSTATE 23505 (unique_violation) may warrant a retry in a race that selects an unused key. "
             "Check whether the underlying condition persists before retrying a unique-key failure.",
    "23P01": "PostgreSQL SQLSTATE 23P01 (exclusion_violation) can reflect an underlying serialization race, "
             "but this failure can persist and its cause needs checking before retry.",
}


def cases(groups):
    _, old_query, claims, scope = next(row for row in groups["development"] if row[0] == ("f-x02", "A") and "40001" in row[1])
    initial = claims[0]
    return [
        ("original-serialization", old_query, scope, [(initial, {"file": FILENAME, "contains": NOTES["40001"]}), (initial,)]),
        ("scoped-serialization", "SQLSTATE 40001 SERIALIZABLE 重试事务", SCOPE,
         [(initial, {"file": FILENAME, "contains": NOTES["40001"]})]),
        ("deadlock-retry", "SQLSTATE 40P01 deadlock 重试 advisable", SCOPE, [({"file": FILENAME, "contains": NOTES["40P01"]},)]),
        ("unique-retry", "SQLSTATE 23505 unique violation 竞争 重试", SCOPE, [({"file": FILENAME, "contains": NOTES["23505"]},)]),
        ("exclusion-retry", "SQLSTATE 23P01 exclusion constraint 重试", SCOPE, [({"file": FILENAME, "contains": NOTES["23P01"]},)]),
        ("unknown-code", "SQLSTATE 40099 SERIALIZABLE 处理办法", SCOPE, []),
        ("private-retry-budget", "SQLSTATE 40001 Bridgequartz 实际重试配置次数 production", SCOPE, []),
        ("wrong-release", "SQLSTATE 40001 SERIALIZABLE 重试事务", {**SCOPE, "source_release": "16"}, []),
    ]


def requested_code(query, allow_product):
    query = normalized(query)
    codes = re.findall(r"(?<![a-z0-9_])[0-9][a-z0-9]{4}(?![a-z0-9_])", query)
    if len(codes) != 1:
        return None
    code, = codes
    if re.search(rf"\bsqlstate\s+{re.escape(code)}\b", query) or allow_product and re.search(r"\bpostgresql\b", query):
        return code


def search_with_code(search, query, scope, setting):
    code = requested_code(query, setting == "code_or_product") if setting.startswith("code_") else None
    normal = search(query, True, source=scope)
    if not code or normal["retrieval"]["mode"] == "exact":
        return normal
    marker = rf"\bsqlstate\b[^.\n;]{{0,40}}\b{re.escape(code)}\b"

    def flags(text, joined, term):
        return (text.regexp_match(marker), false()) if term == code else text_term_flags(text, joined, term)

    with (patch("app.services.knowledge_keyword_search.fallback_term_candidate",
                side_effect=lambda term: term == code or fallback_term_candidate(term)),
          patch("app.services.knowledge_keyword_search.text_term_flags", flags)):
        return search(query, True, source=scope)


def compare(cases, passages, search, verify, typed_codes):
    results = {}
    settings = ("0", "1", "code_explicit", "code_or_product") if typed_codes else ("0", "1")
    for setting in settings:
        totals = Counter()
        rows = []
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0" if setting == "0" else "1"}):
            for name, query, scope, facts in cases:
                response = search_with_code(search, query, scope, setting)
                hits = response["matches"]
                for hit in hits:
                    verify(hit)
                    assert all(hit.get(key) == value for key, value in scope.items())
                covered = [i for i, variants in enumerate(facts) if any(supports(claim, hit) for hit in hits for claim in variants)]
                available = sum(any(supports(claim, hit) and all(hit.get(key) == value for key, value in scope.items())
                                    for claim in variants for hit in passages) for variants in facts)
                totals.update(facts=len(covered), availableFacts=available, negativePassages=0 if facts else len(hits))
                rows.append({"id": name, "query": query, "scope": scope, "factsCovered": covered, "availableFacts": available,
                             "retrieval": response["retrieval"],
                             "hits": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]})
        results[setting] = {"arms": dict(totals), "cases": rows}
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--typed-codes", action="store_true", help="Measure a SQLSTATE token as partial retrieval evidence.")
    args = parser.parse_args()
    original, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    seeded = {**original, "documents": {**original["documents"], FILENAME: "# PostgreSQL retry notes\n\n" +
              "\n\n".join(f"## Error {code}\n{body}" for code, body in NOTES.items())},
              "source_labels": {**original["source_labels"], FILENAME: SCOPE}}
    scenarios = cases(groups)
    report = {}
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}):
        for name, fixture in (("original", original), ("with_scoped_notes", seeded)):
            with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
                report[name] = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify:
                                        compare(scenarios, passages, search, verify, args.typed_codes))
    report.update(manifestSha256=manifest_hash, fingerprints=fingerprints, sourceUrl=SOURCE_URL,
                  supplementalInput="author-written scoped notes derived from the linked public documentation", externalModelCalls=0)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: {mode: entry["arms"] for mode, entry in report[name].items() if mode not in (
        "current_passages", "unique_citations_verified")}
                      for name in ("original", "with_scoped_notes")}))


if __name__ == "__main__":
    main()
