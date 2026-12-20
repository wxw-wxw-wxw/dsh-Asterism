"""Replay all frozen keyword requests and compare them with the archived combined run."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


def replay(groups, archive, search, verify):
    report = {}
    for group, rows in groups.items():
        baseline = archive[group]["rows"]
        assert len(baseline) == len(rows)
        stats, changes = {}, []
        for setting in ("0", "1"):
            label = "default" if setting == "0" else "combined"
            coverage, prior = defaultdict(set), defaultdict(set)
            expected, totals, output_sizes = {}, Counter(), []
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                for ((case, arm), query, claims, scope), old in zip(rows, baseline, strict=True):
                    turn = case, arm
                    assert (case, arm, query, scope, len(claims)) == (old["id"], old["arm"], old["query"],
                                                                     old["scope"], old["expectedFacts"])
                    expected[turn] = len(claims)
                    response = search(query, True, source=scope, language_hints=True)
                    hits = response["matches"]
                    assert len(hits) <= 3
                    for hit in hits:
                        verify(hit)
                        assert all(hit.get(key) == value for key, value in scope.items())
                    if response.get("source_scope", {}).get("status") == "missing":
                        assert scope and not hits
                        totals["missingEditions"] += 1
                    old_keyword = old["arms"]["keyword"]
                    found = [[i for i, claim in enumerate(claims) if supports(claim, hit)] for hit in hits]
                    old_facts = {i for items in old_keyword["facts"] for i in items}
                    new_facts = {i for items in found for i in items}
                    coverage[turn].update(new_facts)
                    prior[turn].update(old_facts)
                    refs = [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]
                    sent = sum(len(hit["text"].encode("utf-8")) for hit in hits)
                    output_sizes.append(sent)
                    totals.update(requests=1, passages=len(hits), withFirstEvidence=int(bool(found and found[0])),
                                  withAnyEvidence=int(bool(new_facts)), noAnswerQueries=int(not claims),
                                  noAnswerWithCandidates=int(not claims and bool(hits)),
                                  noAnswerPassages=0 if claims else len(hits),
                                  sameReferenceOrder=int(refs == old_keyword["references"]))
                    if setting == "1" and (old_facts != new_facts or refs != old_keyword["references"]):
                        changes.append({"id": case, "arm": arm, "query": query, "scope": scope,
                                        "before": {"facts": sorted(old_facts), "refs": old_keyword["references"]},
                                        "after": {"facts": sorted(new_facts), "refs": refs}})
            stats[label] = {**totals, "totalEvidence": sum(expected.values()), "evidenceFound": sum(map(len, coverage.values())),
                            "answerableTurns": sum(count > 0 for count in expected.values()),
                            "completeTurns": sum(count > 0 and len(coverage[turn]) == count for turn, count in expected.items()),
                            "evidenceAdded": sum(len(coverage[turn] - prior[turn]) for turn in expected),
                            "evidenceLost": sum(len(prior[turn] - coverage[turn]) for turn in expected),
                            "medianSourceBytes": median(output_sizes), "totalSourceBytes": sum(output_sizes)}
        report[group] = {"stats": stats, "combinedDifferences": changes}
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--archived-combined", required=True, type=Path)
    args = parser.parse_args()
    fixture, groups, manifest_digest, digests = load_corpus_and_queries(args)
    manifest_path = args.snapshot / "manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    for split in ("development", "holdout"):
        groups[f"curated_{split}"] = [((case["id"], "curated"), terms, case["claims"], {})
                                      for case in manifest["cases"] if case["split"] == split for terms in case["queries"]]
    archive_data = args.archived_combined.read_bytes()
    archive = json.loads(archive_data)
    assert archive["manifestSha256"] == manifest_digest and archive["fingerprints"] == digests
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify:
                          {"groups": replay(groups, archive, search, verify)})
    report.update(externalCalls=0, manifestSha256=manifest_digest, fingerprints=digests,
                  archivedCombinedSha256=sha256(archive_data).hexdigest())
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: {mode: [row["requests"], row["evidenceFound"], row["totalEvidence"], row["evidenceLost"],
                                      row["noAnswerWithCandidates"]] for mode, row in value["stats"].items()}
                      for group, value in report["groups"].items()}))


if __name__ == "__main__":
    main()
