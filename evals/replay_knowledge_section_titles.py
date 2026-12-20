"""Test exact section-title navigation in frozen PostgreSQL and Gin editions."""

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
from app.services.knowledge import document_query


SCOPES = ({"source_product": "postgresql", "source_release": "17"}, {"source_product": "gin", "source_release": "1.11"})
SECTION_NUMBER = re.compile(r"^(?:\d+\.)+\s+")


def section_title(section):
    return SECTION_NUMBER.sub("", section.rsplit(" / ", 1)[-1]).strip()


def catalog(passages, scope):
    groups = defaultdict(dict)
    display = {}
    for hit in passages:
        if not hit["section"] or not all(hit.get(key) == value for key, value in scope.items()):
            continue
        title = section_title(hit["section"])
        if not 4 <= len(title) <= 200 or not 1 <= len(document_query(normalized(title))[1]) <= 12:
            continue
        if normalized(title) == normalized(Path(hit["filename"]).stem):
            continue
        key = hit["document_id"], hit["version"], hit["section"]
        label = normalized(title)
        display.setdefault(label, title)
        groups[label].setdefault(key, hit)
    return {display[label]: list(found.values()) for label, found in sorted(groups.items())}


def record(hits):
    return [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]


def trial(passages, search, verify, groups, verify_production):
    output = {}
    for scope in SCOPES:
        topics = catalog(passages, scope)
        rows = []
        production_differences = []
        totals = Counter(titles=len(topics), ambiguous=sum(len(hits) != 1 for hits in topics.values()))
        for title, candidates in topics.items():
            if len(candidates) != 1:
                continue
            heading, = candidates
            expected = heading["citation_id"]
            for setting in ("0", "1"):
                with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                    with patch("app.api.knowledge.scoped_section_heading", return_value=None):
                        result = search(title, True, source=scope)
                    actual = search(title, True, source=scope)["matches"] if verify_production else None
                baseline = result["matches"]
                direct = normalized(title) in normalized(heading["text"])
                preferred = [heading, *[hit for hit in baseline if hit["citation_id"] != expected]][:len(baseline)] if (
                    direct and result["retrieval"]["mode"] == "exact") else baseline
                for hit in baseline + preferred + (actual or []):
                    verify(hit)
                    assert all(hit.get(key) == value for key, value in scope.items())
                rank = lambda values: next((n for n, hit in enumerate(values, 1) if hit["citation_id"] == expected), None)
                before, after = rank(baseline), rank(preferred)
                totals.update({f"matches_{setting}": int(before is not None), f"first_{setting}": int(before == 1),
                               f"with_title_matches_{setting}": int(after is not None), f"with_title_first_{setting}": int(after == 1)})
                if verify_production:
                    live_rank = rank(actual)
                    totals.update({f"production_matches_{setting}": int(live_rank is not None),
                                   f"production_first_{setting}": int(live_rank == 1)})
                    if live_rank != after or len(actual) != len(baseline):
                        production_differences.append({"title": title, "mode": setting, "simulatedRank": after,
                                                       "actualRank": live_rank, "actual": record(actual)})
                if before != after:
                    rows.append({"title": title, "queryMode": setting, "beforeRank": before, "afterRank": after,
                                 "reference": record([heading])[0], "before": record(baseline), "after": record(preferred)})
        output[scope["source_product"]] = {"scope": scope, "totals": dict(totals), "changes": rows}
        if verify_production:
            output[scope["source_product"]]["productionDifferences"] = production_differences
    if verify_production:
        archive_differences = []
        for setting in ("0", "1"):
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                for group, rows in groups.items():
                    for turn, query, _, scope in rows:
                        with patch("app.api.knowledge.scoped_section_heading", return_value=None):
                            before = search(query, True, source=scope, language_hints=True)
                        after = search(query, True, source=scope, language_hints=True)
                        for hit in after["matches"]:
                            verify(hit)
                            assert all(hit.get(key) == value for key, value in scope.items())
                        if before != after:
                            archive_differences.append({"group": group, "id": turn[0], "mode": setting, "query": query})
        output.update(archivedDifferences=archive_differences, archivedQueries=2 * sum(map(len, groups.values())))
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--verify-production", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify:
                          trial(passages, search, verify, groups, args.verify_production))
    report.update(manifestSha256=manifest_hash, fingerprints=fingerprints, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({scope["source_product"]: report[scope["source_product"]]["totals"] for scope in SCOPES}))


if __name__ == "__main__":
    main()
