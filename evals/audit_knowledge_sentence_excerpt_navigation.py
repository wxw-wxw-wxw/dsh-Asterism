"""Compare the navigation filter with the archived whole-passage coverage trial."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys

from audit_knowledge_sentence_excerpt_dedup import fully_covers, tool_messages, verify_evidence

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from app.services.knowledge_navigation import page_navigation


def compare_case(control, filtered, archived, answers, claim_rows, expected, navigation):
    removed, retained_ids, whole_navigation = set(), set(), set()
    for (args, original, _), (candidate_args, candidate, _), (old_args, old, _) in zip(
            tool_messages(control), tool_messages(filtered), tool_messages(archived), strict=True):
        assert args == candidate_args == old_args and original == old
        retained = []
        for hit in original["data"]["matches"]:
            citation = hit["citation_id"]
            if hit.get("excerpt") is True and citation in navigation:
                assert fully_covers(navigation[citation], hit)
                removed.add(citation)
                continue
            if hit.get("excerpt") is not True and page_navigation(hit):
                whole_navigation.add(citation)
            retained_ids.add(citation)
            retained.append(hit)
        assert candidate == {**original, "data": {**original["data"], "matches": retained}}

    prior = {item["id"] for item in answers.get("sourceChecks", ()) if item["verified"]}
    assert prior <= {item["id"] for item in control["sourceChecks"] if item["verified"]}
    omitted = removed - retained_ids
    result = verify_evidence(control, filtered, claim_rows, expected, prior - omitted)
    return {**result, "omittedNavigationCitations": sorted(omitted), "priorNavigationCitationsOmitted": len(prior & omitted),
            "wholeNavigationPassagesRetained": len(whole_navigation)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("previous", "report", "answers", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    paths = {name: getattr(args, name).read_bytes() for name in ("previous", "report", "answers")}
    previous, report, answers = (json.loads(paths[name]) for name in ("previous", "report", "answers"))
    mode = report["comparison"]
    assert mode["offline"] and mode["A"] == previous["comparison"]["B"] == "omit-excerpts-covered-by-complete-results"
    assert mode["B"] == "omit-pure-page-navigation-excerpts"
    assert previous["comparison"]["offline"] and not answers["comparison"]["offline"]
    assert all(archive["comparison"]["planSha256"] == mode["planSha256"] for archive in (previous, answers))
    assert report["manifest"] == previous["manifest"]
    cases = report["manifest"]["cases"]
    assert len(report["results"]) == len(previous["results"]) == 2 * len(cases)
    navigation = {item["citation_id"]: item for item in report["navigationSources"]}
    assert len(navigation) == len(report["navigationSources"]) and all(page_navigation(item) for item in navigation.values())
    rows = {(row["id"], row["arm"]): row for row in report["results"]}
    old = {row["id"]: row for row in previous["results"] if row["arm"] == "B"}
    answered = {row["id"]: row for row in answers["results"] if row["arm"] == "B"}
    expected = {case["id"]: case["strictEvidence"]["B"] for case in previous["comparison"]["fixedEvidence"]}
    results = []
    for case in cases:
        case_id = case["id"]
        results.append(compare_case(rows[case_id, "A"], rows[case_id, "B"], old[case_id], answered.get(case_id, {}),
                                    case["claims"], expected[case_id], navigation))
    totals = {arm: {key: sum(row[arm][key] for row in results) for key in results[0][arm]} for arm in ("A", "B")}
    output = {"fingerprints": {key: sha256(raw).hexdigest() for key, raw in paths.items()}, "modelRequests": 0,
              "factsPreserved": sum(row["facts"] for row in results), "totals": totals, "cases": results,
              "priorCitationsRetained": sum(row["priorAnswerCitations"] for row in results),
              "priorNavigationCitationsOmitted": sum(row["priorNavigationCitationsOmitted"] for row in results)}
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(totals))


if __name__ == "__main__":
    main()
