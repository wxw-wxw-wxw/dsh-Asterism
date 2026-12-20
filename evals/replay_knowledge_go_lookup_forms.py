"""Check standalone Go API spelling against the prior and current HTTP paths."""

import argparse
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.services.knowledge_keyword_search import QUALIFIED_API


GO = {"source_product": "go", "source_release": "1.25"}
SYMBOLS = {
    "sync.RWMutex": ("go-1.25-sync.md", "type RWMutex"),
    "sync.RWMutex.RLock": ("go-1.25-sync.md", "func (*RWMutex) RLock"),
    "http.Request.Context": ("go-1.25-http-request.md", "func (*Request) Context"),
    "sql.DB.BeginTx": ("go-1.25-database-sql.md", "func (*DB) BeginTx"),
    "context.WithDeadlineCause": ("go-1.25-context.md", "func WithDeadlineCause"),
}
FORMS = ("{}", "{}()", "`{}（）`。", "{}.", "`{}`.", "{}().")


def prior_form(normalized_query, pattern=QUALIFIED_API):
    return QUALIFIED_API.fullmatch(normalized_query.strip(" `*?!\t\r\n")) if pattern is QUALIFIED_API else None


def trial(groups, search, verify, lowercase=False):
    result = {}
    for opt in ("0", "1"):
        records = []
        archived_differences = []
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": opt}):
            def observe(query, scope):
                with patch("app.services.knowledge_keyword_search.standalone_go_api", side_effect=prior_form):
                    before = search(query, True, source=scope)
                after = search(query, True, source=scope)
                for hit in [*before["matches"], *after["matches"]]:
                    verify(hit)
                    assert all(hit.get(key) == value for key, value in scope.items())
                return before, after

            for symbol, (filename, heading) in SYMBOLS.items():
                for form in FORMS:
                    query = form.format(symbol.lower() if lowercase else symbol)
                    before, after = observe(query, GO)
                    hit, = after["matches"]
                    assert hit["filename"] == filename and hit["section"].rsplit(" / ", 1)[-1].startswith(heading)
                    assert after["retrieval"] == {"mode": "api_heading", "heading_citation_id": hit["citation_id"]}
                    records.append({"query": query, "before": before["retrieval"]["mode"], "after": "api_heading",
                                    "reference": [hit["filename"], hit["start_line"], hit["end_line"]]})

            for query, scope in (("sync.UnknownAPI().", GO), ("sync.RWMutex..", GO),
                                 ("sync.RWMutex().", {**GO, "source_release": "9.99"})):
                before, after = observe(query, scope)
                assert before == after and after["matches"] == []

            for name, rows in groups.items():
                for turn, query, _, scope in rows:
                    before, after = observe(query, scope)
                    if before != after:
                        archived_differences.append({"group": name, "id": turn[0], "arm": turn[1], "query": query,
                                                     "before": before["retrieval"], "after": after["retrieval"]})
        result[opt] = {"forms": records, "previousHeadingHits": sum(row["before"] == "api_heading" for row in records),
                       "currentHeadingHits": len(records), "negativeControls": 3,
                       "archivedDifferences": archived_differences, "archivedQueries": sum(map(len, groups.values()))}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--lowercase", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        output = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify:
                          trial(groups, search, verify, args.lowercase))
    output.update(manifestSha256=manifest_hash, fingerprints=fingerprints, externalCalls=0)
    if args.lowercase:
        output["queryForms"] = "lowercase"
    with args.output.open("x", encoding="utf-8") as report:
        report.write(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({mode: [output[mode]["previousHeadingHits"], output[mode]["currentHeadingHits"],
                             len(output[mode]["archivedDifferences"])] for mode in ("0", "1")}))


if __name__ == "__main__":
    main()
