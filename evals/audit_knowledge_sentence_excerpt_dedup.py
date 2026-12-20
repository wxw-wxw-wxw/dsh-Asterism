"""Verify excerpt deduplication and whole-passage coverage at the DSH model boundary."""

import argparse
from hashlib import sha256
from itertools import accumulate
import json
from pathlib import Path

from score_asterism_rag import evidence, supports


def tool_messages(row):
    *search, final = row["steps"]
    calls = [call for step in search for call in step["calls"]]
    actual = {item["id"]: item for item in row["results"]}
    receipts = {item["id"]: item for item in row["providerResults"]}
    assert len(actual) == len(receipts) == len(calls) == 2
    assert set(actual) == set(receipts) == set(final["receivedResults"])
    for call in calls:
        assert call["name"] == "knowledge_search"
        result = actual[call["id"]]
        receipt = receipts[call["id"]]
        assert not result["error"] and len(result["text"].encode()) == receipt["bytes"]
        message = json.loads(result["text"])
        assert sum(item.get("excerpt") is True for item in message["data"]["matches"]) == receipt["extra"]
        yield call["args"], message, receipt


def verify_evidence(original, adjusted, claims, expected, prior_citations):
    result = {"id": original["id"], "facts": len(expected), "priorAnswerCitations": len(prior_citations)}
    for arm, row in (("A", original), ("B", adjusted)):
        assert row["end"] == "completed"
        assert all(step["usage"] is None and not step.get("providerDispatched") for step in row["steps"])
        visible = evidence(row)
        assert [index for index, claim in enumerate(claims) if any(supports(claim, hit) for hit in visible)] == expected
        assert all(item["verified"] for item in row["sourceChecks"])
        reopened = {item["id"] for item in row["sourceChecks"]}
        assert prior_citations <= reopened == {item["citation"] for item in visible}
        result[arm] = {"toolMessageBytes": sum(item["bytes"] for item in row["providerResults"]),
                       "excerpts": sum(item["extra"] for item in row["providerResults"]), "reopenedCitations": len(reopened)}
    return result


def compare_case(original, deduplicated, previous, claims, expected):
    prior_excerpts = set()
    for (args, full, _), (optimized_args, adjusted, _), (old_args, old, _) in zip(
            tool_messages(original), tool_messages(deduplicated), tool_messages(previous), strict=True):
        assert args == optimized_args == old_args and full == old
        retained = []
        for hit in full["data"]["matches"]:
            if hit.get("excerpt") is True:
                key = json.dumps([full["data"].get("source_scope"), hit], sort_keys=True)
                if key in prior_excerpts:
                    continue
                prior_excerpts.add(key)
            retained.append(hit)
        assert adjusted == {**full, "data": {**full["data"], "matches": retained}}

    prior_citations = {item["id"] for item in previous["sourceChecks"] if item["verified"]}
    return verify_evidence(original, deduplicated, claims, expected, prior_citations)


def fully_covers(passage, excerpt):
    if passage.get("excerpt") or passage["is_current"] is not True:
        return False
    fields = {"text", "start_line", "end_line", "excerpt"}
    if {key: value for key, value in passage.items() if key not in fields} != {
            key: value for key, value in excerpt.items() if key not in fields}:
        return False
    first, last = excerpt["start_line"], excerpt["end_line"]
    start = passage["start_line"]
    return (0 < len(excerpt["text"].encode()) <= 384 and start <= first <= last <= passage["end_line"]
            and excerpt["text"] in "\n".join(passage["text"].split("\n")[first - start:last - start + 1]))


def compare_coverage_case(original, filtered, previous, claims, expected, answers):
    batches = [len(step["calls"]) for step in original["steps"][:-1]]
    assert batches == [len(step["calls"]) for step in filtered["steps"][:-1]]
    cutoff = [end for size, end in zip(batches, accumulate(batches), strict=True) for _ in range(size)]
    assert len(cutoff) == 2 and all(batches)
    original_tools = list(tool_messages(original))
    removed = []
    for index, ((args, full, _), (filtered_args, adjusted, _), (old_args, old, _)) in enumerate(zip(
            original_tools, tool_messages(filtered), tool_messages(previous), strict=True)):
        assert args == filtered_args == old_args and full == old
        available = [(source, result) for source, (_, result, _) in enumerate(original_tools[:cutoff[index]])
                     if source != index and result["data"].get("source_scope") == full["data"].get("source_scope")]
        retained = []
        for hit in full["data"]["matches"]:
            cover = next((source for source, message in available if any(fully_covers(passage, hit)
                         for passage in message["data"]["matches"])), None) if hit.get("excerpt") is True else None
            if cover is None:
                retained.append(hit)
            else:
                removed.append({"queryIndex": index, "coverQueryIndex": cover, "citationId": hit["citation_id"],
                                "from": hit["start_line"], "to": hit["end_line"]})
        assert adjusted == {**full, "data": {**full["data"], "matches": retained}}
    referenced = {item["id"] for item in answers.get("sourceChecks", ()) if item["verified"]}
    return {**verify_evidence(original, filtered, claims, expected, referenced), "coveredExcerpts": removed}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path)
    parser.add_argument("report", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--full-coverage", action="store_true")
    parser.add_argument("--answers", type=Path)
    args = parser.parse_args()
    raw, old_raw = args.report.read_bytes(), args.previous.read_bytes()
    report, old = json.loads(raw), json.loads(old_raw)
    comparison = report["comparison"]
    expected_mode = "omit-excerpts-covered-by-complete-results" if args.full_coverage else "same-excerpts-with-exact-turn-deduplication"
    assert comparison["B"] == expected_mode and comparison["offline"]
    assert old["comparison"]["offline"] == args.full_coverage and comparison["planSha256"] == old["comparison"]["planSha256"]
    pair_count = len(report["manifest"]["cases"])
    assert report["manifest"] == old["manifest"] and len(report["results"]) == len(old["results"]) == 2 * pair_count
    by_turn = {(row["id"], row["arm"]): row for row in report["results"]}
    old_b = {row["id"]: row for row in old["results"] if row["arm"] == "B"}
    expected = {item["id"]: item["strictEvidence"] for item in old["comparison"]["fixedEvidence"]}
    source = {}
    answer_hash = {}
    if args.full_coverage:
        assert args.answers is not None
        answer_bytes = args.answers.read_bytes()
        answers = json.loads(answer_bytes)
        assert not answers["comparison"]["offline"] and answers["comparison"]["planSha256"] == comparison["planSha256"]
        source = {row["id"]: row for row in answers["results"] if row["arm"] == "B"}
        assert set(source) <= set(expected)
        answer_hash = {"answerReportSha256": sha256(answer_bytes).hexdigest()}
    rows = []
    for case in report["manifest"]["cases"]:
        case_id = case["id"]
        pair = (by_turn[case_id, "A"], by_turn[case_id, "B"], old_b[case_id], case["claims"], expected[case_id]["B"])
        rows.append(compare_coverage_case(*pair, source.get(case_id, {})) if args.full_coverage else compare_case(*pair))
    totals = {arm: {key: sum(row[arm][key] for row in rows) for key in rows[0][arm]} for arm in ("A", "B")}
    result = {"reportSha256": sha256(raw).hexdigest(), "previousSha256": sha256(old_raw).hexdigest(),
              "modelRequests": 0, "factsPreserved": sum(row["facts"] for row in rows),
              "priorAnswerCitationsPreserved": sum(row["priorAnswerCitations"] for row in rows), "totals": totals, "cases": rows,
              **answer_hash}
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(totals))
