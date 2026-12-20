"""Check whether two focused searches can cover the original multi-part question budget."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


PLANS = {
    ("f-x02", "A"): ("SERIALIZABLE retry transaction", None),
    ("f-x03", "B"): ("SKIP LOCKED PostgreSQL queue", "database sql DB concurrent goroutines"),
    ("f-x07", "B"): ("MaxMultipartMemory multipart form", "ParseMultipartForm maxMemory multipart"),
    ("f-x09", "B"): (None, None),
}


def replay(groups, search, verify):
    result = {}
    for setting in ("0", "1"):
        totals = {arm: Counter() for arm in ("archived", "focused")}
        changes = []
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
            for turn, plan in PLANS.items():
                rows = [row for group in ("development", "holdout") for row in groups[group] if row[0] == turn]
                assert len(rows) == len(plan) == 2
                outputs = {}
                for arm in totals:
                    covered = set()
                    outcomes = []
                    claims = rows[0][2]
                    for (_, query, expected, scope), focused in zip(rows, plan, strict=True):
                        assert expected == claims
                        if focused and arm == "focused":
                            query = focused
                        response = search(query, True, source=scope)
                        hits = response["matches"]
                        for hit in hits:
                            verify(hit)
                            assert all(hit.get(key) == value for key, value in scope.items())
                        facts = {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
                        covered.update(facts)
                        totals[arm].update(queries=1, bytes=sum(len(hit["text"].encode()) for hit in hits),
                                           negativePassages=0 if claims else len(hits))
                        outcomes.append({"query": query, "scope": scope, "facts": sorted(facts),
                                         "refs": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]})
                    totals[arm].update(facts=len(covered), availableFacts=len(claims),
                                       fullyCovered=int(bool(claims) and len(covered) == len(claims)))
                    outputs[arm] = {"facts": sorted(covered), "queries": outcomes}
                changes.append({"id": turn[0], "archivedArm": turn[1], "arms": outputs})
        result[setting] = {"totals": totals, "turns": changes}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify: replay(groups, search, verify))
    report.update(manifestSha256=manifest_hash, fingerprints=fingerprints, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({mode: report[mode]["totals"] for mode in ("0", "1")}))


if __name__ == "__main__":
    main()
