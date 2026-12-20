"""Audit cue eligibility and answer quality when DSH chooses its own queries."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_asterism_rag import evidence, reply_outcome


def normal_empty(payload):
    data = payload.get("data") or {}
    scope = data.get("source_scope")
    return (payload.get("status") == "empty" and payload.get("truncated") is False
            and data.get("matches") == [] and (data.get("retrieval") or {}).get("mode") == "empty"
            and ("source_scope" not in data or scope is not None and scope.get("status") == "present"))


def audit_turn(row, case, requests, grade, model_limit, *, report_edition_fields=False):
    arm = row["arm"]
    assert row["knowledge"] and arm in ("A", "B") and 1 <= len(row["steps"]) <= model_limit
    assert row["end"] == "completed" or row.get("stop") == "model_limit"
    calls = {call["id"]: call for step in row["steps"] for call in step["calls"]}
    assert all(call["name"] == "knowledge_search" for call in calls.values())
    terms = {call["args"]["query"].strip() for call in calls.values() if isinstance(call["args"].get("query"), str)}
    assert all(item["query"] in terms for item in requests)
    assert sum(item["status"] not in (404, 422) for item in requests) <= 2
    assert all((item["sourceProduct"], item["sourceRelease"]) ==
               (case["scope"].get("source_product"), case["scope"].get("source_release")) for item in requests)
    receipts = {result["id"]: None if result["error"] else json.loads(result["text"]) for result in row["results"]}
    assert len(receipts) == len(row["results"]) and set(receipts) <= set(calls)

    eligible_steps, cue_steps = 0, 0
    inputs, outputs = 0, 0
    statuses = []
    for step in row["steps"]:
        assert step["providerDispatched"] is True and set(step["tools"]) <= {"knowledge_search"}
        received = [receipts[receipt] for receipt in step["receivedResults"]]
        eligible = not step["tools"] and len(received) == 2 and all(item is not None and normal_empty(item) for item in received)
        cue = arm == "B" and eligible
        statuses = [item["status"] if item else "tool_error" for item in received]
        assert step["emptyReply"]["eligible"] == eligible and step["emptyReply"]["cue"] == cue
        assert step["emptyReply"]["statuses"] == statuses
        eligible_steps += eligible
        cue_steps += cue
        usage = step["usage"]
        step_inputs = usage["inputTokens"] + usage.get("cacheReadTokens", 0) + usage.get("cacheWriteTokens", 0)
        assert usage["totalTokens"] == step_inputs + usage["outputTokens"]
        inputs += step_inputs
        outputs += usage["outputTokens"]
    assert eligible_steps <= 1 and cue_steps <= 1

    passages = evidence(row)
    received_citations = {passage["citation"] for passage in passages}
    assert all(ref["verified"] and ref["id"] in received_citations for ref in row["sourceChecks"])
    outcome = reply_outcome(row)
    settled = [item["status"] if item else "tool_error" for item in receipts.values()]
    result = {"eligible": bool(eligible_steps), "cue": bool(cue_steps), "searches": requests,
              "receiptStatuses": statuses, "settledReceiptStatuses": settled,
              "receivedPassages": len(received_citations), "stop": row.get("stop"),
              "replyOutcome": outcome, "modelRequests": len(row["steps"]),
              "inputsWithCache": inputs, "outputTokens": outputs, "totalTokens": inputs + outputs, **grade}
    if report_edition_fields:
        fields = [("source_product" in call["args"], "source_release" in call["args"]) for call in calls.values()]
        result.update(editionFieldUsage={"omittedBoth": fields.count((False, False)), "productOnly": fields.count((True, False)),
                                         "releaseOnly": fields.count((False, True)), "paired": fields.count((True, True))},
                      invalidArgumentReceipts=settled.count("invalid_arguments"))
    if expected := case["passages"][0]:
        relevant = {passage["citation"] for passage in passages
                    if passage["file"] == expected["file"] and expected["contains"] in passage["text"]}
        cited = {ref["id"] for ref in row["sourceChecks"]}
        result.update(requiredEvidenceRetrieved=bool(relevant),
                      answerWithVerifiedSource=outcome == "answered" and grade["answeredClaims"] and bool(relevant & cited))
    return result


def audit(run, grades):
    comparison = run["comparison"]
    assert comparison["A"] == "natural-search-cue-off" and comparison["B"] == "natural-search-cue-on"
    cases = run["manifest"]["cases"]
    case_id = comparison.get("caseId")
    expected_requests_limit = 6 if case_id is not None else 24
    if case_id is not None:
        assert [case["id"] for case in cases] == [case_id]
    else:
        assert len(cases) == 4
    assert set(grades) == {case["id"] for case in cases}
    assert len(run["results"]) == 2 * len(cases) and all(set(arms) == {"A", "B"} for arms in grades.values())
    assert comparison["modelRequestsLimit"] == len(run["results"]) * run["modelLimit"] == expected_requests_limit
    results = []
    for case in cases:
        case_id = case["id"]
        arm_results = {}
        for arm in ("A", "B"):
            row, = [row for row in run["results"] if row["id"] == case_id and row["arm"] == arm]
            requests = [request for request in run["searchRequests"] if request["id"] == case_id and request["arm"] == arm]
            arm_results[arm] = audit_turn(row, case, requests, grades[case_id][arm], run["modelLimit"],
                                         report_edition_fields="caseId" in comparison)
        results.append({"id": case_id, "answerable": any(case["passages"]), "arms": arm_results})
    totals = {}
    for arm in ("A", "B"):
        unknown = [case["arms"][arm] for case in results if not case["answerable"]]
        controls = [case["arms"][arm] for case in results if case["answerable"]]
        rows = unknown + controls
        totals[arm] = {
            "eligibleUnknownQuestions": sum(row["eligible"] for row in unknown),
            "eligibleControls": sum(row["eligible"] for row in controls),
            "cueActivations": sum(row["cue"] for row in rows),
            "readableAbstentions": sum(row["replyOutcome"] == "answered" and row["abstainedOnDeploymentFacts"] for row in unknown),
            "unsupportedSideClaimsOnUnknown": sum(row["unsupportedSideClaims"] for row in unknown),
            "controlsWithRequiredEvidence": sum(row["requiredEvidenceRetrieved"] for row in controls),
            "controlsCoveringClaims": sum(row["replyOutcome"] == "answered" and row["answeredClaims"] for row in controls),
            "controlsWithVerifiedCitation": sum(row["answerWithVerifiedSource"] for row in controls),
            "httpSearches": sum(len(row["searches"]) for row in rows),
            "modelRequests": sum(row["modelRequests"] for row in rows),
            "inputsWithCache": sum(row["inputsWithCache"] for row in rows),
            "outputTokens": sum(row["outputTokens"] for row in rows),
            "totalTokens": sum(row["totalTokens"] for row in rows),
        }
    return {"comparison": comparison, "arms": totals, "cases": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("run", "grades", "output"):
        parser.add_argument(argument, type=Path)
    args = parser.parse_args()
    inputs = [args.run.read_bytes(), args.grades.read_bytes()]
    result = audit(*(json.loads(raw) for raw in inputs))
    result["sha256"] = dict(zip(("run", "grades"), (sha256(raw).hexdigest() for raw in inputs), strict=True))
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result["arms"], ensure_ascii=True))
