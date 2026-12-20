"""Compare semantic slot counts and distance thresholds on archived, scope-verified rankings."""

import argparse
from hashlib import sha256
import json
from pathlib import Path


def prepare_rows(standard, pressure):
    rows = []
    for case in standard["rows"]:
        literal, hybrid = (case["arms"][key] for key in ("literal", "hybrid"))
        trace = hybrid["semantic_trace"]
        assert len(trace) <= 1
        rows.append({"suite": "standard", "id": case["id"], "query": case["query"],
                     "group": case["group"], "split": case["split"], "limit": 3,
                     "expected": sorted({event for event, _, _ in case["expected"]}),
                     "literal": [hit["event"] for hit in literal["returned"]],
                     "candidates": trace[0]["candidates"] if trace else [],
                     "current": [hit["event"] for hit in hybrid["returned"]]})
    for case in pressure["rows"]:
        assert case["query"]["offset"] == 0
        group = case["case"].split("-")[1].rstrip("0123456789")
        rows.append({"suite": "pressure", "id": case["case"], "query": case["query"]["q"],
                     "group": group, "split": "holdout", "limit": case["query"]["limit"],
                     "expected": sorted(case["targets"]),
                     "literal": [hit["event"] for hit in case["returned"] if hit["matchedFields"] != ["semantic"]],
                     "candidates": case["verifiedProductionPool"],
                     "current": [hit["event"] for hit in case["returned"]]})
    return rows


def project_results(row, slots, max_distance):
    literal = row["literal"]
    spare = min(1 if literal else slots, 3 - len(literal))
    accepted = [item["event"] for item in row["candidates"]
                if item["event"] not in literal and item["distance"] <= max_distance]
    return (literal + accepted[:spare])[:row["limit"]]


def summarize(rows):
    answerable = [r for r in rows if r["expected"]]
    negatives = [r for r in rows if not r["expected"]]
    return {"queries": len(rows), "answerable": len(answerable),
            "allTargetsRetrieved": sum(set(r["expected"]) <= set(r["returned"]) for r in answerable),
            "nonTargetCandidatesOnAnswerableQueries": sum(len(set(r["returned"]) - set(r["expected"])) for r in answerable),
            "noAnswerQueries": len(negatives), "noAnswerQueriesWithCandidates": sum(bool(r["returned"]) for r in negatives),
            "candidatesOnNoAnswerQueries": sum(len(r["returned"]) for r in negatives)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("standard", type=Path)
    parser.add_argument("pressure", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    standard_text = args.standard.read_bytes()
    pressure_text = args.pressure.read_bytes()
    standard, pressure = json.loads(standard_text), json.loads(pressure_text)
    assert standard["summary"]["offline_pass"]
    assert standard["embedding"] == pressure["model"] and pressure["semanticDistanceThreshold"] == 0.5
    rows = prepare_rows(standard, pressure)
    assert all(project_results(r, 2, 0.5) == r["current"] for r in rows), "Control must reproduce every archived response"
    grid = []
    for slots in (2, 3):
        for distance in (0.35, 0.40, 0.42, 0.45, 0.50, 0.55):
            selected = [{**r, "returned": project_results(r, slots, distance)} for r in rows]
            groups = {"standard": [r for r in selected if r["suite"] == "standard"],
                      "standardHoldout": [r for r in selected if r["suite"] == "standard" and r["split"] == "holdout"],
                      "pressure": [r for r in selected if r["suite"] == "pressure"]}
            grid.append({"semanticOnlySlots": slots, "maxDistance": distance,
                         "groups": {name: summarize(bucket) for name, bucket in groups.items()},
                         "changedQueries": [{"suite": r["suite"], "id": r["id"], "query": r["query"],
                                             "expected": r["expected"], "before": r["current"], "after": r["returned"]}
                                            for r in selected if r["returned"] != r["current"]]})
    report = {"standard": args.standard.as_posix(), "standardSha256": sha256(standard_text).hexdigest(),
              "pressure": args.pressure.as_posix(), "pressureSha256": sha256(pressure_text).hexdigest(),
              "embedding": standard["embedding"], "externalModelRequests": 0,
              "baselineResponsesVerified": len(rows),
              "design": "Replay the scoped candidate pools. Preserve literal results, exact-query bypass, the total page limit and the one slot after literal hits. Non-target candidates are outside the preset target events and may still be useful. Candidate changes are retrieval evidence, not final-answer grades.",
              "grid": grid}
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    for entry in grid:
        print(entry["semanticOnlySlots"], entry["maxDistance"],
              {k: [v["allTargetsRetrieved"], v["candidatesOnNoAnswerQueries"], v["nonTargetCandidatesOnAnswerableQueries"]]
               for k, v in entry["groups"].items()})


if __name__ == "__main__":
    main()
