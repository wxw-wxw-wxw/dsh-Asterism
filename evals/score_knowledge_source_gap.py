"""Audit the two-slot source-gap trial. Keep actual billed usage separate from shared steps."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_asterism_rag import evidence, score, supports


def summarize(report):
    assert report["complete"] and report["comparison"]["B"] == "replay-first-batch-fill-missing-product"
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    offline = report["comparison"]["offline"]
    arms = ["B"] if offline else ["A", "B"]
    unchanged = set(report.get("unchangedIds", []))
    assert unchanged <= cases.keys()
    assert sorted((row["id"], row["arm"]) for row in report["results"]) == sorted(
        (key, arm) for key in cases for arm in arms if arm != "B" or key not in unchanged)
    rows = []
    for row in report["results"]:
        key, arm = row["id"], row["arm"]
        assert row["end"] == "completed" and row["knowledge"]
        queries = [item for item in report["searchRequests"] if (item["id"], item["arm"]) == (key, arm)]
        assert 0 < len(queries) <= 2 and all(item["status"] == 200 for item in queries)
        assert all(not item["error"] and len((json.loads(item["text"]).get("data") or {}).get("matches", [])) <= 3
                   for item in row["results"])
        assert all((step.get("usage") is None) == (offline or bool(step.get("syntheticDispatch"))) for step in row["steps"])
        claims = cases[key]["claims"]
        first, final = evidence(row, row["steps"][:2]), evidence(row)
        if row.get("gap"):
            assert len(queries) == 2 and queries[1]["query"] == row["gap"]["query"]
        rows.append({"id": key, "arm": arm, "queries": [item["query"] for item in queries],
                     "auto": row.get("gap"), "claims": len(claims),
                     "first": sum(any(supports(c, hit) for hit in first) for c in claims),
                     "final": sum(any(supports(c, hit) for hit in final) for c in claims),
                     "evidence": [{"file": hit["file"], "from": hit["from"], "to": hit["to"],
                                   "claims": [i for i, c in enumerate(claims) if supports(c, hit)]} for hit in final]})
    return sorted(rows, key=lambda row: (row["id"], row["arm"]))


def analyze(report, reviews):
    # Manual fact grades are separate from the requirement for a real, reopened citation.
    grades = {}
    for row in report["results"]:
        key = row["id"] + "/" + row["arm"]
        case = next(item for item in report["manifest"]["cases"] if item["id"] == row["id"])
        checked = {item["id"] for item in row["sourceChecks"] if item["verified"]}
        cited = {}
        for hit in evidence(row):
            if hit["citation"] not in checked or hit["citation"] not in row["answer"]:
                continue
            indexes = [i for i, claim in enumerate(case["claims"]) if supports(claim, hit)]
            if indexes:
                ref = hit["file"], hit["from"], hit["to"]
                cited[ref] = {"file": ref[0], "from": ref[1], "to": ref[2], "claims": indexes}
        grades[key] = {**reviews[key], "citations": list(cited.values())}
    assert set(grades) == set(reviews)
    # Never synthesize B answers for non-triggered questions.
    unchanged = set(report["unchangedIds"])
    active = [row for row in report["results"] if row["id"] not in unchanged]
    assert all(row.get("gap") for row in active if row["arm"] == "B")
    paired = {**report, "results": active,
              "searchRequests": [q for q in report["searchRequests"] if q["id"] not in unchanged]}
    output = score(paired, {row["id"] + "/" + row["arm"]: grades[row["id"] + "/" + row["arm"]] for row in active})
    output["unchanged"] = [{"id": row["id"], "review": grades[row["id"] + "/A"],
                            "tokens": sum(step["usage"]["totalTokens"] for step in row["steps"])}
                           for row in report["results"] if row["id"] in unchanged]
    output["resumeSha256"] = report.get("resumeSha256")
    # There are no reference searches in this trial. Synthetic dispatches are DSH steps only.
    del output["fixedQueryTop3"]
    for row in output["cases"]:
        del row["fixedTop3Claims"]
        row["dshSteps"] = row["requests"]
        row["requests"] = row["usageRecords"]
    for totals in output["totals"].values():
        totals["dshSteps"] = totals["modelRequests"]
        totals["modelRequests"] = totals["usageRecords"]
    # A paid for the shared planner. Count that usage once on each side for comparable totals.
    shared = [row["steps"][0]["usage"] for row in active if row["arm"] == "A"]
    actual_b = output["totals"]["B"]["tokens"]
    output["sharedFirstTokens"] = {key: sum(item.get(key, 0) for item in shared) for key in actual_b}
    output["comparableBTokens"] = {key: actual_b[key] + output["sharedFirstTokens"][key] for key in actual_b}
    output["comparableBRequests"] = output["totals"]["B"]["modelRequests"] + len(shared)
    output["reviews"] = reviews
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--reviews", type=Path)
    args = parser.parse_args()
    raw = args.trace.read_bytes()
    report = json.loads(raw)
    result = {"rawTrace": args.trace.as_posix(), "rawTraceSha256": sha256(raw).hexdigest(),
              "replay": summarize(report)}
    if not report["comparison"]["offline"]:
        result.update(analyze(report, json.loads(args.reviews.read_bytes())))
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
