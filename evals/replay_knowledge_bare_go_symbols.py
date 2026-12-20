"""Use unique declarations in a frozen Go edition as a navigation-retrieval benchmark."""

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.schemas.retrieval import normalized


SCOPE = {"source_product": "go", "source_release": "1.25"}
DECLARATION = re.compile(r"^(?:func\s+(?:\(\*?\w+\)\s+)?|type\s+)([A-Z][A-Za-z0-9_]*)\b")
ARMS = ("current", "whole_identifier", "unique_declaration")


def collect_catalog(passages):
    definitions = defaultdict(dict)
    for hit in passages:
        if not all(hit.get(key) == value for key, value in SCOPE.items()):
            continue
        segment = (hit["section"] or "").rsplit(" / ", 1)[-1]
        if symbol := DECLARATION.match(segment):
            key = (hit["document_id"], hit["version"], hit["section"])
            definitions[symbol[1]].setdefault(key, hit)
    return {symbol: next(iter(positions.values())) for symbol, positions in sorted(definitions.items()) if len(positions) == 1}


def trace(hits):
    return [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]


def navigation_trial(passages, search, verify, groups, verify_production):
    catalog = collect_catalog(passages)
    changes = []
    totals = {arm: Counter() for arm in (*ARMS, "production") if verify_production or arm != "production"}
    differences = []
    for symbol, gold in catalog.items():
        expected = gold["citation_id"]
        primary = normalized(symbol)
        word = re.compile(rf"(?<![a-z0-9_]){re.escape(primary)}(?![a-z0-9_])")
        with patch("app.api.knowledge.scoped_go_symbol_heading", return_value=None):
            response = search(symbol, True, source=SCOPE, language_hints=True)
            with patch("app.api.knowledge.PROMPT_SEARCH_LIMIT", len(passages)):
                wide = search(symbol, True, source=SCOPE, language_hints=True)["matches"]
        old = response["matches"]
        assert wide[:len(old)] == old

        def ranked(hit):
            body = normalized(hit["text"])
            return primary in body, bool(word.search(body))

        replies = {"current": old, "whole_identifier": sorted(wide, key=ranked, reverse=True)[:len(old)],
                   "unique_declaration": sorted(wide, key=lambda hit: (
                       ranked(hit)[0], hit["citation_id"] == expected, ranked(hit)[1]), reverse=True)[:len(old)]}
        if verify_production:
            actual = search(symbol, True, source=SCOPE, language_hints=True)
            replies["production"] = actual["matches"]
            if actual["matches"][:1] != replies["unique_declaration"][:1] or len(actual["matches"]) != len(old):
                differences.append(symbol)
        expected_ranks = {}
        for arm, hits in replies.items():
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in SCOPE.items())
            rank = next((n for n, hit in enumerate(hits, 1) if hit["citation_id"] == expected), None)
            expected_ranks[arm] = rank
            totals[arm].update(rank1=int(rank == 1), top3=int(rank is not None), passages=len(hits),
                               changed=int(hits != old))
        if len(set(expected_ranks.values())) > 1:
            changes.append({"symbol": symbol, "declaredAt": trace([gold])[0], "ranks": expected_ranks,
                            "candidates": {arm: trace(hits) for arm, hits in replies.items()}})
    result = {"uniqueGoSymbols": len(catalog), "arms": totals, "changes": changes}
    if verify_production:
        archive_differences = []
        for combined in ("0", "1"):
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": combined}):
                for group, rows in groups.items():
                    for turn, query, _, scope in rows:
                        with patch("app.api.knowledge.scoped_go_symbol_heading", return_value=None):
                            before = search(query, True, source=scope, language_hints=True)
                        after = search(query, True, source=scope, language_hints=True)
                        for hit in after["matches"]:
                            verify(hit)
                            assert all(hit.get(key) == value for key, value in scope.items())
                        if before != after:
                            archive_differences.append({"combined": combined, "group": group, "id": turn[0], "query": query})
        result.update(productionDifferences=differences, archivedDifferences=archive_differences,
                      archiveQueriesChecked=2 * sum(map(len, groups.values())))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--verify-production", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify:
                          navigation_trial(passages, search, verify, groups, args.verify_production))
    report.update(externalCalls=0, sourceScope=SCOPE, manifestSha256=manifest_hash, fingerprints=fingerprints)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"symbols": report["uniqueGoSymbols"], "arms": report["arms"]}))


if __name__ == "__main__":
    main()
