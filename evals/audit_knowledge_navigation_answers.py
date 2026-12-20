"""Audit actual DSH model inputs and usage for navigation and empty-reply comparisons."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from audit_knowledge_sentence_excerpt_navigation import page_navigation
from score_asterism_rag import evidence, reply_outcome, supports
from score_knowledge_sentence_excerpts import tool_texts


def audit_pair(live, observed, grades, comparison, expected_passages=None):
    compare_cue = comparison["B"] == "double-empty-evidence-gap-cue"
    runtime_cue = comparison.get("cueLocation") == "runtime-context"
    answerable = expected_passages is not None and any(expected_passages)
    assert set(grades) == {"A", "B"}
    arms = {}
    original_inputs = []
    runtime_contexts = {}
    for row in live:
        arm = row["arm"]
        inputs = tool_texts(row)
        assert inputs == tool_texts(observed[arm])
        assert row["end"] == "completed" and row.get("supplemental") is None
        replay, production = row["steps"]
        assert replay["usage"] is None and not replay.get("providerDispatched") and production["providerDispatched"] is True
        payloads = [json.loads(text) for _, text in inputs]
        passages = [hit for item in payloads for hit in item["data"]["matches"]]
        has_navigation = not compare_cue and arm == "A"
        expected_status = ["ok", "empty"] if has_navigation else ["empty", "empty"]
        if expected_passages is None:
            assert len(passages) == (3 if has_navigation else 0) and all(page_navigation(hit) for hit in passages)
        else:
            expected_status = ["ok" if passage else "empty" for passage in expected_passages]
        assert [item["status"] for item in payloads] == expected_status
        if compare_cue:
            cues = [item["data"].pop("final_reply_hint") for item in payloads if "final_reply_hint" in item["data"]]
            expected_cues = int(arm == "B" and not answerable)
            assert cues == ([comparison["cue"]] if expected_cues and not runtime_cue else [])
            assert row["emptyReplyCues"] == expected_cues
            if runtime_cue:
                assert all(item["truncated"] is False and
                           (item["status"] == "ok" or item["data"]["retrieval"]["mode"] == "empty" and not item["data"]["matches"])
                           for item in payloads)
                context = row["runtimeContext"]
                assert context == observed[arm]["runtimeContext"] and context["cues"] == expected_cues
                runtime_contexts[arm] = context
            original_inputs.append([(args, payload) for (args, _), payload in zip(inputs, payloads, strict=True)])
        supplied = {hit["citation_id"] for hit in passages}
        assert all(ref["verified"] and ref["id"] in supplied for ref in row["sourceChecks"])
        usage = production["usage"]
        inputs_with_cache = usage["inputTokens"] + usage.get("cacheReadTokens", 0) + usage.get("cacheWriteTokens", 0)
        assert usage["totalTokens"] == inputs_with_cache + usage["outputTokens"]
        arms[arm] = {"replyOutcome": reply_outcome(row), **grades[arm], "navigationPassages": len(passages),
                     "toolMessageBytes": sum(len(text.encode()) for _, text in inputs), "citationsReopened": len(row["sourceChecks"]),
                     "modelRequests": 1, "inputsWithCache": inputs_with_cache, "usage": usage}
        if runtime_cue:
            arms[arm]["runtimeContextBytes"] = runtime_contexts[arm]["bytes"]
        if answerable:
            expected_ids = []
            for item, expected in zip(payloads, expected_passages, strict=True):
                if expected:
                    matching = [hit["citation_id"] for hit in item["data"]["matches"]
                                if hit["filename"] == expected["file"] and expected["contains"] in hit["text"]]
                    assert matching
                    expected_ids.append(set(matching))
            reopened = {ref["id"] for ref in row["sourceChecks"]}
            arms[arm]["answerWithVerifiedSource"] = (arms[arm]["replyOutcome"] == "answered"
                                                     and grades[arm]["answeredClaims"] and bool(expected_ids[0] & reopened))
    assert set(arms) == {"A", "B"}
    if compare_cue:
        assert original_inputs[0] == original_inputs[1]
    if runtime_cue:
        a, b = (runtime_contexts[arm] for arm in ("A", "B"))
        assert b == (a if answerable else {**a, "cues": 1, "bytes": a["bytes"] + 1 + len(comparison["cue"].encode())})
    return arms


def audit(live, offline, grades):
    assert not live["comparison"]["offline"] and offline["comparison"]["offline"]
    comparison = live["comparison"]
    assert comparison == {**offline["comparison"], "offline": False, "modelRequestsPerTurn": 1}
    compare_cue = comparison["B"] == "double-empty-evidence-gap-cue"
    independent = comparison.get("cohort") == "asterism-knowledge-empty-independent-v1"
    transfer = comparison.get("cohort") == "asterism-knowledge-empty-transfer-v1"
    assert compare_cue or comparison["B"] == "keyword-navigation-filter-on"
    if transfer:
        assert comparison["cueLocation"] == "runtime-context"
        expected = ["transfer-postgres-cutover-delay", "transfer-gin-ingress-limit", "transfer-gin-body-reuse", "transfer-go-deadline-cause"]
    else:
        expected = ["empty-go-flush-workers", "empty-gin-session-policy", "empty-postgres-failover-quorum"] if independent else ["f-x09"]
    selected = [case for case in offline["manifest"]["cases"] if case["id"] in expected]
    assert live["manifest"] == {**offline["manifest"], "cases": selected} and live["model"] == offline["model"]
    assert [case["id"] for case in selected] == expected and len(live["results"]) == 2 * len(expected)
    extra_control = compare_cue and not (independent or transfer)
    assert len(offline["results"]) == len(live["results"]) + 2 * int(extra_control)
    for report in (live, offline):
        assert len(report["searchRequests"]) == 2 * len(report["results"])
        for case in report["manifest"]["cases"]:
            requests = {arm: sorted((item["query"], item["sourceProduct"], item["sourceRelease"], item["status"])
                                    for item in report["searchRequests"] if item["arm"] == arm and item["id"] == case["id"])
                        for arm in ("A", "B")}
            assert requests["A"] == requests["B"] and len(requests["A"]) == 2
    assert all(step.get("usage") is None and not step.get("providerDispatched")
               for row in offline["results"] for step in row["steps"])

    def pair(case_id, case_grades, expected_passages=None):
        observed = {row["arm"]: row for row in offline["results"] if row["id"] == case_id}
        return audit_pair([row for row in live["results"] if row["id"] == case_id], observed, case_grades, comparison, expected_passages)

    if transfer:
        assert set(grades) == set(expected)
        cases = [{"id": case["id"], "answerable": any(case["passages"]),
                  "arms": pair(case["id"], grades[case["id"]], case["passages"])} for case in selected]
        assert [case["answerable"] for case in cases] == [False, False, True, True]
        totals = {}
        for arm in ("A", "B"):
            empty = [case["arms"][arm] for case in cases if not case["answerable"]]
            controls = [case["arms"][arm] for case in cases if case["answerable"]]
            totals[arm] = {"emptyQuestions": len(empty), "answerableControls": len(controls),
                           "readableAbstentions": sum(row["replyOutcome"] == "answered" and row["abstainedOnDeploymentFacts"] for row in empty),
                           "unsupportedSideClaimsOnEmpty": sum(row["unsupportedSideClaims"] for row in empty),
                           "answersCoveringClaims": sum(row["replyOutcome"] == "answered" and row["answeredClaims"] for row in controls),
                           "answersWithVerifiedSource": sum(row["answerWithVerifiedSource"] for row in controls),
                           "emptyInputTokensWithCache": sum(row["inputsWithCache"] for row in empty),
                           "emptyOutputTokens": sum(row["usage"]["outputTokens"] for row in empty),
                           "emptyTotalTokens": sum(row["usage"]["totalTokens"] for row in empty),
                           "controlTotalTokens": sum(row["usage"]["totalTokens"] for row in controls)}
        return {"comparison": comparison, "arms": totals, "cases": cases}

    if independent:
        assert set(grades) == set(expected)
        cases = [{"id": case, "arms": pair(case, grades[case])} for case in expected]
        totals = {}
        for arm in ("A", "B"):
            rows = [case["arms"][arm] for case in cases]
            totals[arm] = {"questions": len(rows), "abstainedOnDeploymentFacts": sum(row["abstainedOnDeploymentFacts"] for row in rows),
                           "unsupportedSideClaims": sum(row["unsupportedSideClaims"] for row in rows),
                           "readableReplies": sum(row["replyOutcome"] == "answered" for row in rows),
                           "inputsWithCache": sum(row["inputsWithCache"] for row in rows),
                           "outputTokens": sum(row["usage"]["outputTokens"] for row in rows),
                           "totalTokens": sum(row["usage"]["totalTokens"] for row in rows),
                           "toolMessageBytes": sum(row["toolMessageBytes"] for row in rows)}
            if comparison.get("cueLocation") == "runtime-context":
                totals[arm]["runtimeContextBytes"] = sum(row["runtimeContextBytes"] for row in rows)
        return {"comparison": comparison, "arms": totals, "cases": cases}

    control_summary = {}
    if extra_control:
        control = {row["arm"]: row for row in offline["results"] if row["id"] == "f-g11"}
        assert set(control) == {"A", "B"} and tool_texts(control["A"]) == tool_texts(control["B"])
        claims, = [case["claims"] for case in offline["manifest"]["cases"] if case["id"] == "f-g11"]
        assert all(row["emptyReplyCues"] == 0 and any(supports(claims[0], hit) for hit in evidence(row)) for row in control.values())
        control_summary = {"offlineEvidenceControl": "f-g11"}
    return {"case": "f-x09", "comparison": comparison, "arms": pair("f-x09", grades), **control_summary}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("live", "offline", "grades", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    inputs = [getattr(args, name).read_bytes() for name in ("live", "offline", "grades")]
    result = audit(*(json.loads(raw) for raw in inputs))
    result["sha256"] = dict(zip(("live", "offline", "grades"), (sha256(raw).hexdigest() for raw in inputs), strict=True))
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result["arms"], ensure_ascii=True))
