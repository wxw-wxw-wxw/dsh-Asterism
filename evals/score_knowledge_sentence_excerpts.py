"""Score the controlled DSH excerpt trial and count actual provider dispatches."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_asterism_rag import evidence, score, supports


def tool_texts(row):
    final = row["steps"][-1]
    results = {item["id"]: item["text"] for item in row["results"] if not item["error"]}
    calls = [call for step in row["steps"] for call in step["calls"]]
    assert len(calls) == len(results) == 2 and set(results) == set(final["receivedResults"])
    return [(call["args"], results[call["id"]]) for call in calls]


def audit_holdout_inputs(report):
    comparison = report["comparison"]
    assert comparison["offline"] and comparison["split"] == "holdout" and len(report["results"]) == 16
    expected = {item["id"]: item["strictEvidence"] for item in comparison["fixedEvidence"]}
    rows = {(row["id"], row["arm"]): row for row in report["results"]}
    summary = []
    for case in report["manifest"]["cases"]:
        case_id = case["id"]
        record = {"id": case_id, "answerable": bool(case["claims"]), "facts": len(case["claims"])}
        changed = False
        for arm in ("A", "B"):
            row = rows[case_id, arm]
            assert row["end"] == "completed" and all(step["usage"] is None and not step.get("providerDispatched") for step in row["steps"])
            passages = evidence(row)
            found = [i for i, claim in enumerate(case["claims"]) if any(supports(claim, hit) for hit in passages)]
            assert found == expected[case_id][arm]
            record[arm] = {"retrievedClaims": len(found), "excerpts": sum(hit["extra"] for hit in row["providerResults"]),
                           "toolMessageBytes": sum(len(text.encode()) for _, text in tool_texts(row))}
        for (args_a, text_a), (args_b, text_b) in zip(tool_texts(rows[case_id, "A"]), tool_texts(rows[case_id, "B"]), strict=True):
            assert args_a == args_b
            original, expanded = json.loads(text_a), json.loads(text_b)
            expanded["data"]["matches"] = [hit for hit in expanded["data"]["matches"] if hit.get("excerpt") is not True]
            assert original == expanded
            changed |= text_a != text_b
        assert record["A"]["excerpts"] == 0 and changed == bool(record["B"]["excerpts"])
        summary.append(record)
    assert [row["id"] for row in summary if row["B"]["excerpts"]] == comparison["activatedHoldoutIds"]
    return summary


def evaluate(report, grades, equivalence):
    comparison = report["comparison"]
    assert comparison["excerptBytes"] == 384 and not comparison["offline"]
    heldout = comparison.get("split") == "holdout"
    expected_pairs = len(comparison["activatedHoldoutIds"]) if heldout else 5
    assert comparison["modelRequestsPerTurn"] == 1 and len(report["results"]) == 2 * expected_pairs
    if heldout:
        assert [case["id"] for case in report["manifest"]["cases"]] == comparison["activatedHoldoutIds"]
    output = score(report, grades, equivalence)
    output.pop("fixedQueryTop3")  # This trial grades the same actual search calls in both arms.
    scored = {(row["id"], row["arm"]): row for row in output["cases"]}
    measures = {}
    for raw in report["results"]:
        row = scored[raw["id"], raw["arm"]]
        *replayed, live = raw["steps"]
        assert len(raw["providerResults"]) == 2
        assert all(step["usage"] is None and not step.get("providerDispatched") for step in replayed)
        assert live["providerDispatched"] is True and live["usage"] is not None
        usage = live["usage"]
        inclusive_input = sum(usage.get(field, 0) for field in ("inputTokens", "cacheReadTokens", "cacheWriteTokens"))
        assert inclusive_input + usage["outputTokens"] == usage["totalTokens"]
        strict = next(item for item in comparison["fixedEvidence"] if item["id"] == raw["id"])["strictEvidence"][raw["arm"]]
        assert row["strictRetrievedClaims"] == len(strict)
        row.update(requests=1, nativeSteps=len(raw["steps"]), toolMessageBytes=sum(item["bytes"] for item in raw["providerResults"]),
                   additionalExcerpts=sum(item["extra"] for item in raw["providerResults"]), inclusiveInputTokens=inclusive_input)
        measures.setdefault(raw["arm"], []).append(row)
    for arm, rows in measures.items():
        output["totals"][arm].update(modelRequests=len(rows), **{key: sum(row[key] for row in rows) for key in
            ("nativeSteps", "toolMessageBytes", "additionalExcerpts", "inclusiveInputTokens", "strictRetrievedClaims")})
        output["totals"][arm]["accurateClaims"] = sum(sum(grades[row["id"] + "/" + arm]["facts"]) for row in rows)
    if heldout:
        assert comparison["B"] == "same-top-three-plus-deduplicated-sentence-excerpts"
        changed = [row["id"] for row in measures["B"] if row["additionalExcerpts"]]
        assert set(changed) == set(comparison["activatedHoldoutIds"])
        output["excerptExposure"] = {"liveChanged": changed, "offlineOnlyUnchanged": [case for case in
                                     comparison["screenedHoldoutIds"] if case not in changed]}
    return output


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("report", type=Path)
    cli.add_argument("grades", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--screening", type=Path)
    args = cli.parse_args()
    report_bytes = args.report.read_bytes()
    grades_bytes = args.grades.read_bytes()
    adjudication = json.loads(grades_bytes)
    report = json.loads(report_bytes)
    result = evaluate(report, adjudication["grades"], adjudication["equivalentEvidence"])
    if report["comparison"].get("split") == "holdout":
        assert args.screening is not None
        screening_bytes = args.screening.read_bytes()
        screening = json.loads(screening_bytes)
        assert screening["comparison"]["planSha256"] == report["comparison"]["planSha256"]
        assert screening["comparison"]["activatedHoldoutIds"] == report["comparison"]["activatedHoldoutIds"]
        result["screening"] = {"reportSha256": sha256(screening_bytes).hexdigest(), "cases": audit_holdout_inputs(screening)}
        offline = {(row["id"], row["arm"]): tool_texts(row) for row in screening["results"]}
        assert all(tool_texts(row) == offline[row["id"], row["arm"]] for row in report["results"])
    result.update(reportSha256=sha256(report_bytes).hexdigest(), gradesSha256=sha256(grades_bytes).hexdigest())
    with args.output.open("x", encoding="utf-8") as file:
        file.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result["totals"], ensure_ascii=False))
