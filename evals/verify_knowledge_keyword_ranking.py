"""Verify the optimized Knowledge ranking through the prompt search API."""

import argparse
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid5

from benchmark_knowledge_keyword_coverage import background_documents
from compare_knowledge_retrieval import evaluate
from replay_knowledge_keyword_rank import legacy_keyword_ranking, load_replay_inputs
from replay_knowledge_rank_controls import development_queries, mixed_notes
from replay_knowledge_short_queries import rated


ARMS = ("prior", "optimized")
DOCUMENT_ID_NAMESPACE = "asterism-knowledge-ranking-replay-v1/"


def explicit_api_queries(manifest):
    items = [("f-g01", "context.Context", (0,)), ("f-g02", "context.CancelFunc", (0,)), ("f-g03", "context.Cause", (0,)),
             ("f-g04", "context.AfterFunc", (0,)), ("f-g05", "context.WithDeadline", (0,)), ("f-g07", "sync.Once.Do", (0,)),
             ("f-g08", "sql.ErrNoRows", (0,)), ("f-g09", "sync.WaitGroup.Go", (0, 1)), ("f-x02", "sql.DB.BeginTx", (1,)),
             ("f-x03", "sql.DB", (0,)), ("f-x04", "context.Context", (1,)), ("f-x05", "context.CancelFunc", (0,)),
             ("nonexistent-go-api", "http.FakeMethod", ()), ("different-product-api", "gin.Context", ())]
    development = {row["id"]: row["claims"] for row in manifest["cases"] if row["split"] == "development"}
    cases = [{"id": key, "split": "development", "claims": [development[key][index] for index in indexes]}
             for key, _, indexes in items]
    return {"manifest": {"cases": cases}, "searchRequests": [{"id": key, "query": query, "status": 200, "arm": "api"}
                                                               for key, query, _ in items]}


def replay(report, search, verify, *, samples=1):
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    assert all(case["split"] == "development" for case in cases.values())
    rows, turns = [], {}
    latencies = {arm: [] for arm in ARMS}
    for request in report["searchRequests"]:
        case, query = cases[request["id"]], request["query"]
        scope = {key: request[field] for key, field in (("source_product", "sourceProduct"),
                                                        ("source_release", "sourceRelease")) if request.get(field)}
        assert request["status"] == 200 and len(scope) in (0, 2)

        def search_arm(arm):
            if arm == "prior":
                with legacy_keyword_ranking():
                    return search(query, True, source=scope, language_hints=True)
            return search(query, True, source=scope, language_hints=True)

        reference = {arm: search_arm(arm) for arm in ARMS}
        for sample in range(samples):
            for arm in ARMS if (sample + len(rows)) % 2 == 0 else reversed(ARMS):
                start = perf_counter_ns()
                response = search_arm(arm)
                latencies[arm].append((perf_counter_ns() - start) / 1_000_000)
                assert response == reference[arm]
        original, ranked = (reference[arm] for arm in ARMS)
        if original["retrieval"]["mode"] == "exact" and ranked["retrieval"].get("heading_citation_id"):
            assert ranked["retrieval"]["mode"] == "exact"
            assert ranked["matches"][:min(len(original["matches"]), 2)] == original["matches"][:2], query
        elif original["retrieval"]["mode"] in {"exact", "single_term"}:
            assert original == ranked, query
        for response in reference.values():
            assert all(all(hit.get(key) == value for key, value in scope.items()) for hit in response["matches"])
            if response.get("source_scope", {}).get("status") == "missing":
                assert not response["matches"]
        results = {arm: rated(response, case["claims"], verify) for arm, response in reference.items()}
        coverage = turns.setdefault((case["id"], request["arm"]), {arm: set() for arm in ARMS})
        for arm, result in results.items():
            coverage[arm].update(result["claimRanks"])
        rows.append({"id": case["id"], "arm": request["arm"], "query": query, "scope": scope, "results": results,
                     "headingAppended": bool(reference["optimized"]["retrieval"].get("heading_citation_id"))})

    answerable = [(cases[key[0]], coverage) for key, coverage in turns.items() if cases[key[0]]["claims"]]
    negatives = [row for row in rows if not cases[row["id"]]["claims"]]
    summary = {arm: {
        "claimsFound": sum(len(coverage[arm]) for _, coverage in answerable),
        "addedClaims": sum(len(coverage[arm] - coverage["prior"]) for _, coverage in answerable),
        "lostClaims": sum(len(coverage["prior"] - coverage[arm]) for _, coverage in answerable),
        "fullEvidenceTurns": sum(len(coverage[arm]) == len(case["claims"]) for case, coverage in answerable),
        "negativeQueriesWithCandidates": sum(bool(row["results"][arm]["hits"]) for row in negatives),
    } for arm in ARMS}
    latency = {arm: {"samples": len(values), "median": round(median(values), 2),
                     "p95": round(sorted(values)[ceil(.95 * len(values)) - 1], 2)} for arm, values in latencies.items()}
    return {"queries": len(rows), "claims": sum(len(case["claims"]) for case, _ in answerable), "summary": summary,
            "latencyMs": latency, "rows": rows}


def run(fixture, report, directory, *, samples=1):
    directory.mkdir()
    # Existing exact-match ties use document IDs. Fix those IDs for isolated reruns without changing the app's ordering.
    ids = [uuid5(NAMESPACE_URL, DOCUMENT_ID_NAMESPACE + name) for name in fixture["documents"]]
    with patch("app.api.knowledge.uuid4", side_effect=ids) as document_id:
        result = evaluate(fixture, directory, None,
                          keyword_trial=lambda _, search, verify: replay(report, search, verify, samples=samples))
        assert document_id.call_count == len(ids)
    return {**result, "databaseBytes": (directory / "evaluation.db").stat().st_size}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("independent", type=Path)
    parser.add_argument("historical", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("mixed_notes", type=Path)
    parser.add_argument("--transfer", type=Path, help="Optional completed DSH ranking comparison for fixed-query replay")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    independent, fixture, independent_hash = load_replay_inputs(args.independent, args.snapshot)
    historical, _, historical_hash = load_replay_inputs(args.historical, args.snapshot)
    manifest = (args.snapshot / "manifest.json").read_bytes()
    frozen = json.loads(manifest)
    fixed = development_queries(frozen)
    notes, mixed = mixed_notes(args.mixed_notes)
    extended = {**fixture, "documents": {**fixture["documents"], **{
        filename: content for filename, content, _ in background_documents(0, 5350 - 535)}}}

    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), TemporaryDirectory(prefix="asterism-ranking-") as temp:
        root = Path(temp)
        result = {"independent": run(fixture, independent, root / "independent", samples=3),
                  "historical": run(fixture, historical, root / "historical"),
                  "fixed": run(fixture, fixed, root / "fixed"), "mixed": run(notes, mixed, root / "mixed"),
                  "explicitApi": run(fixture, explicit_api_queries(frozen), root / "api"),
                  "scale": run(extended, independent, root / "scale", samples=3)}
        if args.transfer:
            transferred, _, transfer_hash = load_replay_inputs(args.transfer, args.snapshot)
            result["transfer"] = {"reportSha256": transfer_hash, **run(fixture, transferred, root / "transfer")}
    assert result["independent"]["current_passages"] == 535 and result["scale"]["current_passages"] == 5350
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps({"externalCalls": 0, "holdoutQueriesRun": 0, "documentIdNamespace": DOCUMENT_ID_NAMESPACE,
                                 "independentSha256": independent_hash,
                                 "historicalSha256": historical_hash, "manifestSha256": sha256(manifest).hexdigest(),
                                 "mixedSha256": sha256(args.mixed_notes.read_bytes()).hexdigest(), **result}, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: {field: value[field] for field in ("claims", "summary", "latencyMs")}
                      for key, value in result.items()}, indent=2))


if __name__ == "__main__":
    main()
