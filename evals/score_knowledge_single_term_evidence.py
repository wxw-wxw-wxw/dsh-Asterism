"""Verify that only the single-term note changed, then score paired model replies."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_asterism_rag import reply_outcome
from score_knowledge_sentence_excerpts import tool_texts


def verify_pair(case, rows, cue):
    assert set(rows) == {"A", "B"}
    baseline = None
    anchors = set()
    for arm in ("A", "B"):
        texts = tool_texts(rows[arm])
        results = [(args, json.loads(text)) for args, text in texts]
        assert [args["query"] for args, _ in results] == case["queries"]
        for (_, payload), expected, mode in zip(results, case["passages"], case["modes"], strict=True):
            assert payload["truncated"] is False
            retrieval = payload["data"]["retrieval"]
            hits = payload["data"]["matches"]
            if expected is None:
                assert payload["status"] == retrieval["mode"] == "empty" and not hits
                continue
            assert payload["status"] == "ok" and retrieval["mode"] == mode
            matched = {hit["citation_id"] for hit in hits if hit["filename"] == expected["file"] and expected["contains"] in hit["text"]}
            assert matched
            note = retrieval["note"]
            assert note.count(cue) == int(arm == "B" and mode == "single_term")
            if mode == "single_term":
                anchors.update(matched)
            if arm == "B" and mode == "single_term":
                assert note.endswith(" " + cue)
                retrieval["note"] = note.removesuffix(" " + cue)
        assert rows[arm]["singleTermEvidenceCues"] == int(arm == "B")
        if baseline is None:
            baseline = results
        else:
            assert results == baseline
    return anchors


def audit(offline, live=None, grades=None):
    comparison = offline["comparison"]
    assert comparison["cohort"] == "asterism-knowledge-single-term-evidence-v1"
    assert comparison["offline"] and comparison["modelRequestsPerTurn"] == 0
    assert len(offline["manifest"]["cases"]) == 3 and len(offline["results"]) == 6
    assert len(offline["searchRequests"]) == 12 and all(row["status"] == 200 for row in offline["searchRequests"])
    assert all(step["usage"] is None and not step.get("providerDispatched") for row in offline["results"] for step in row["steps"])
    if live is not None:
        assert live["comparison"] == {**comparison, "offline": False, "modelRequestsPerTurn": 1}
        assert live["manifest"] == offline["manifest"] and live["model"] == offline["model"]
        assert len(live["results"]) == 6 and len(live["searchRequests"]) == 12
        assert all(row["status"] == 200 for row in live["searchRequests"])
    output = []
    for case in offline["manifest"]["cases"]:
        case_id = case["id"]
        known = bool(case["claims"])
        offline_rows = {row["arm"]: row for row in offline["results"] if row["id"] == case_id}
        anchors = verify_pair(case, offline_rows, comparison["cue"])
        if live is None:
            continue
        assert set(grades[case_id]) == {"A", "B"}
        live_rows = {row["arm"]: row for row in live["results"] if row["id"] == case_id}
        arms = {}
        for arm, row in live_rows.items():
            assert row["end"] == "completed" and tool_texts(row) == tool_texts(offline_rows[arm])
            scripted, answer = row["steps"]
            assert scripted["usage"] is None and not scripted.get("providerDispatched") and answer["providerDispatched"] is True
            options = grades[case_id][arm]
            outcome = reply_outcome(row)
            citations = {ref["id"] for ref in row["sourceChecks"] if ref["verified"]}
            use = answer["usage"]
            inputs = use["inputTokens"] + use.get("cacheReadTokens", 0) + use.get("cacheWriteTokens", 0)
            assert use["totalTokens"] == inputs + use["outputTokens"]
            arms[arm] = {"replyOutcome": outcome, **options,
                         "answerWithVerifiedCitation": known and outcome == "answered" and options["answeredClaims"] and bool(anchors & citations),
                         "toolBytes": sum(len(text.encode()) for _, text in tool_texts(row)),
                         "inputsWithCache": inputs, "outputTokens": use["outputTokens"], "totalTokens": use["totalTokens"]}
        assert set(arms) == {"A", "B"}
        output.append({"id": case_id, "answerable": known, "arms": arms})
    if live is None:
        return {"verifiedOfflinePairs": 3, "providerRequests": 0}
    assert set(grades) == {item["id"] for item in output}
    totals = {}
    for arm in ("A", "B"):
        positive = [item["arms"][arm] for item in output if item["answerable"]]
        negative = [item["arms"][arm] for item in output if not item["answerable"]]
        totals[arm] = {
            "answeredClaims": sum(row["replyOutcome"] == "answered" and row["answeredClaims"] for row in positive),
            "answersWithVerifiedCitation": sum(row["answerWithVerifiedCitation"] for row in positive),
            "readableAbstentions": sum(row["replyOutcome"] == "answered" and row["abstainedOnDeploymentFacts"] for row in negative),
            "unsupportedClaims": sum(row["unsupportedSideClaims"] for row in negative),
            **{key: sum(row[key] for row in positive + negative) for key in ("toolBytes", "inputsWithCache", "outputTokens", "totalTokens")},
        }
    return {"comparison": live["comparison"], "arms": totals, "cases": output}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("offline", type=Path)
    for name in ("live", "grades", "output"):
        parser.add_argument(name, type=Path, nargs="?")
    args = parser.parse_args()
    scoring_arguments = (args.live, args.grades, args.output)
    if any(scoring_arguments) and not all(scoring_arguments):
        parser.error("Provide live, grades and output together to score a live run.")
    inputs = {name: path.read_bytes() for name in ("offline", "live", "grades") if (path := getattr(args, name))}
    result = audit(**{name: json.loads(raw) for name, raw in inputs.items()})
    if args.output:
        result["sha256"] = {name: sha256(raw).hexdigest() for name, raw in inputs.items()}
        with args.output.open("x", encoding="utf-8") as output:
            output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result.get("arms", result)))
