"""Measure the evidence and noise removed by limiting single-term fallback."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from compare_knowledge_retrieval import evaluate
from eval_asterism_rag_fixed import matches
from knowledge_sentence_excerpt_trial import document_ids, heldout_searches
from replay_knowledge_keyword_rank import load_replay_inputs


POLICIES = ("current", "at_most_two", "at_most_one", "plain_english_at_most_one")
PLAIN_ENGLISH = re.compile(r"[a-z]+")


def projected(result, policy):
    """Change only final single-term receipts, with no replacement candidates."""
    retrieval = result["retrieval"]
    if retrieval["mode"] != "single_term" or policy == "current":
        return result
    maximum = {"at_most_two": 2, "at_most_one": 1,
               "plain_english_at_most_one": 1 if PLAIN_ENGLISH.fullmatch(retrieval["term"]) else 3}[policy]
    if len(result["matches"]) <= maximum:
        return result
    return {**result, "matches": [], "retrieval": {"mode": "empty"}}


def archived_queries(report):
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    for row in report["searchRequests"]:
        assert row["status"] == 200
        case = cases[row["id"]]
        if "passages" in case:
            # The first passage is the answer anchor. Other passages can be supporting background.
            claims = [case["passages"][0]] if case["passages"][0] else []
        else:
            claims = case["claims"]
        scope = {field: row[key] for field, key in (("source_product", "sourceProduct"), ("source_release", "sourceRelease"))
                 if row.get(key) is not None}
        assert len(scope) in (0, 2)
        yield (row["id"], row["arm"]), row["query"], claims, scope


def supports(claim, hit):
    if "contains" in claim:
        return claim["file"] == hit["filename"] and claim["contains"] in hit["text"]
    return matches(claim, hit)


def replay(queries, search, verify):
    coverage = {policy: defaultdict(set) for policy in POLICIES}
    totals = {policy: Counter() for policy in POLICIES}
    claim_counts = {}
    rows = []
    for turn, query, claims, scope in queries:
        claim_counts[turn] = len(claims)
        result = search(query, True, source=scope, language_hints=True)
        assert "retrieval" in result
        views = {}
        for policy in POLICIES:
            output = projected(result, policy)
            hits = output["matches"]
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            found = {index for index, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
            coverage[policy][turn].update(found)
            totals[policy].update(passages=len(hits), bodyBytes=sum(len(hit["text"].encode()) for hit in hits),
                                  negativeQueriesWithCandidates=int(not claims and bool(hits)),
                                  negativePassages=0 if claims else len(hits),
                                  singleTermQueries=int(output["retrieval"]["mode"] == "single_term"))
            views[policy] = {"retrieval": output["retrieval"], "claims": sorted(found),
                             "citations": [{key: hit[key] for key in ("filename", "start_line", "end_line", "citation_id")}
                                           for hit in hits]}
        if result["retrieval"]["mode"] == "single_term" or any(views["current"] != view for view in views.values()):
            rows.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope,
                         "expectedClaims": len(claims), "policies": views})
    summaries = {}
    for policy, total in totals.items():
        found = coverage[policy]
        summaries[policy] = {**total, "claimsFound": sum(map(len, found.values())),
                             "claimsLost": sum(len(prior - found[turn]) for turn, prior in coverage["current"].items()),
                             "fullEvidenceTurns": sum(count > 0 and len(found[turn]) == count for turn, count in claim_counts.items())}
    return {"queries": len(queries), "answerableTurns": sum(count > 0 for count in claim_counts.values()),
            "expectedClaims": sum(claim_counts.values()), "policies": summaries, "singleTermQueries": rows}


def synthetic_trial(search):
    weak = search("missing-system record control", True)
    rescue = search("unindexed zephyr policy", True)
    exact = search("record", True)
    assert weak["retrieval"] == {"mode": "single_term", "term": "record"}
    assert rescue["retrieval"] == {"mode": "single_term", "term": "zephyr"}
    assert len(weak["matches"]) == len(rescue["matches"]) == 3 and exact["retrieval"]["mode"] == "exact"
    assert any("seventeen minutes" in hit["text"] for hit in rescue["matches"])
    return {policy: {"genericPassages": len(projected(weak, policy)["matches"]),
                     "rescuePassages": len(projected(rescue, policy)["matches"]),
                     "explicitExactPassages": len(projected(exact, policy)["matches"])} for policy in POLICIES}


def load_corpus_and_queries(args):
    development, fixture, dev_hash = load_replay_inputs(args.development, args.snapshot)
    holdout, same_fixture, holdout_hash = load_replay_inputs(args.holdout, args.snapshot)
    assert fixture == same_fixture
    holdout = {**holdout, "searchRequests": list(heldout_searches(holdout))}
    groups = {"development": development, "holdout": holdout}
    hashes = {"development": dev_hash, "holdout": holdout_hash}
    manifest_sha = sha256((args.snapshot / "manifest.json").read_bytes()).hexdigest()
    for name in ("natural", "northglass"):
        data = getattr(args, name).read_bytes()
        report = json.loads(data)
        assert manifest_sha == report["comparison"]["manifestSha256"]
        assert development["manifest"]["documents"] == report["manifest"]["documents"]
        groups[name] = report
        hashes[name] = sha256(data).hexdigest()
    queries = {name: list(archived_queries(report)) for name, report in groups.items()}
    assert [len(rows) for rows in queries.values()] == [32, 16, 15, 4]
    return fixture, queries, manifest_sha, hashes


def add_archive_arguments(parser):
    for name in ("snapshot", "development", "holdout", "natural", "northglass", "output"):
        parser.add_argument(name, type=Path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, queries, manifest_sha, hashes = load_corpus_and_queries(args)

    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}):
        with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify: {
                name: replay(rows, search, verify) for name, rows in queries.items()})
        documents = {f"context-{i}.md": f"The system record number is {i}." for i in range(3)}
        documents.update({"procedure.md": "Zephyr retains data for seventeen minutes.",
                          "overview.md": "Zephyr is covered in the handbook.",
                          "glossary.md": "Zephyr is listed in the glossary."})
        with TemporaryDirectory() as temp:
            controlled = evaluate({"documents": documents, "old_versions": {}, "cases": []}, Path(temp), None,
                                  keyword_trial=lambda _, search, _verify: synthetic_trial(search))
    result.update(synthetic=controlled, externalCalls=0, manifestSha256=manifest_sha, fingerprints=hashes)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: result[name]["policies"] for name in queries}))


if __name__ == "__main__":
    main()
