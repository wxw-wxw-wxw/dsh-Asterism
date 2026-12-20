"""Score paired turns using human adjudications and observed tool evidence."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
from statistics import median
import sys


def evidence(row, steps=None, *, delivered_only=True):
    if steps is None:
        steps = row["steps"]
    received = {item for step in steps for item in step["receivedResults"]}
    passages = []
    for result in row["results"]:
        if result.get("error") or delivered_only and result["id"] not in received:
            continue
        content = result["text"]
        if row.get("knowledge", row["arm"] == "B"):
            data = json.loads(content).get("data") or {}
            for hit in data.get("matches", []):
                passages.append({"file": hit["filename"], "from": hit["start_line"], "to": hit["end_line"],
                                 "text": hit["text"], "citation": hit["citation_id"]})
            for hit in data.get("native_matches", []):
                passages.append({"file": hit["filename"], "from": hit["start_line"], "to": hit["end_line"],
                                 "text": hit["text"]})
            continue
        if (path := re.search(r"<path>(.*?)</path>", content)):
            file = path[1].replace("\\", "/").rsplit("/", 1)[-1]
            lines = re.findall(r"(?m)^(\d+): (.*)$", content)
            if lines:
                passages.append({"file": file, "from": int(lines[0][0]), "to": int(lines[-1][0]),
                                 "text": "\n".join(line for _, line in lines)})
        else:
            file = None
            for line in content.splitlines():
                if re.fullmatch(r"(?:[^<>:\s]+[/\\])*[^<>:\s]+\.(?:md|txt)", line):
                    file = line.replace("\\", "/").rsplit("/", 1)[-1]
                elif not line:
                    file = None
                elif file and (matched := re.fullmatch(r"Line (\d+): (.*)", line)):
                    number = int(matched[1])
                    passages.append({"file": file, "from": number, "to": number, "text": matched[2]})
    return passages


def overlap(claim, passage):
    return passage["file"] == claim["file"] and passage["from"] <= claim["line"] <= passage["to"]


def supports(claim, passage):
    return overlap(claim, passage) and norm(claim["anchor"]) in norm(passage["text"])


def norm(value):
    return " ".join(value.split()).casefold()


def reply_outcome(row):
    """Separate a native completion event from user-facing answer text."""
    if row["end"] != "completed":
        return "failed"
    answer = row["answer"].strip()
    if not answer:
        return "empty"
    text = re.sub(r"<｜｜DSML｜｜ calls>\s*<｜｜DSML｜｜ invoke\b(?:(?!</?｜｜DSML｜｜ calls>).)*?"
                  r"</｜｜DSML｜｜ invoke>\s*</｜｜DSML｜｜ calls>", "", answer, flags=re.DOTALL)
    if not text.strip():
        return "tool_markup"
    return "answered"


def failure_stage(reply, answerable, correct, observations, grounded):
    if grounded:
        return None
    if reply != "answered":
        return "incomplete_reply"
    if answerable and not all(observations):
        return "missing_evidence"
    if not correct:
        return "wrong_answer" if answerable else "unsupported_answer"
    return "missing_citation"


def attach_fixed_passages(report, corpus):
    """Recover the exact ranked fragment bodies from the hash-verified source snapshot."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
    from app.services.knowledge import split_document

    chunks = {}
    for document in report["manifest"]["documents"]:
        file = document["file"]
        content = (corpus / file).read_bytes()
        if hashlib.sha256(content).hexdigest() != document["sha256"]:
            raise ValueError(f"Corpus byte hash differs: {file}")
        chunks[file] = list(split_document(content.decode(), markdown=file.endswith(".md")))
    for query in report["diagnostic"]:
        for hit in query["hits"]:
            chunk = chunks[hit["file"]][hit["chunk"] - 1]
            if (chunk.start_line, chunk.end_line) != (hit["from"], hit["to"]):
                raise ValueError(f"Chunk projection does not match the observed retrieval: {hit}")
            hit["text"] = chunk.text


def review(report):
    for row in report["results"]:
        print(f"\n--- {row['id']} {row['arm']} {row['end']} {reply_outcome(row)} {row.get('stop', '')} {row.get('attemptedTool', '')}")
        print(row["answer"])
        print("Observed evidence:", json.dumps([{key: value for key, value in item.items() if key != "text"}
                                                 for item in evidence(row)], ensure_ascii=False))
        print("Verified clickable references:", json.dumps(row["sourceChecks"], ensure_ascii=False))


def score(report, grades, equivalent_evidence=None):
    cases = {item["id"]: item for item in report["manifest"]["cases"]}
    equivalent_evidence = equivalent_evidence or {}
    rows = []
    for raw in report["results"]:
        key = raw["id"] + "/" + raw["arm"]
        grade = grades[key]
        claims = cases[raw["id"]]["claims"]
        assert len(grade["facts"]) == len(claims), key
        claim_sources = [[claim, *equivalent_evidence.get(raw["id"], {}).get(str(index), [])]
                         for index, claim in enumerate(claims)]
        observed = evidence(raw)
        observations = [[item for item in observed if any(supports(source, item) for source in sources)]
                        for sources in claim_sources]
        returned = evidence(raw, delivered_only=False)
        returned_claims = sum(any(supports(source, item) for source in sources for item in returned)
                              for sources in claim_sources)
        cited_claims = set()
        seen_citations = set()
        supported_citations = 0
        for ref in grade.get("citations", []):
            indexes = ref["claims"]
            locator = ref["file"], ref["from"], ref["to"]
            assert locator not in seen_citations, key
            seen_citations.add(locator)
            observed_citation = False
            for index in indexes:
                sources = [source for source in claim_sources[index] if overlap(source, ref)]
                assert sources, (key, ref, claims[index])
                if any(supports(source, hit) for hit in observations[index] for source in sources):
                    cited_claims.add(index)
                    observed_citation = True
            supported_citations += observed_citation
        clickable = {
            index for index, sources in enumerate(claim_sources)
            if any(item["verified"] and any(overlap(source, item) for source in sources)
                   and any(hit.get("citation") == item["id"] for hit in observations[index])
                   for item in raw["sourceChecks"])
        }
        first_full_evidence = None
        if claims and all(observations):
            for index in range(len(raw["steps"])):
                visible = evidence(raw, raw["steps"][:index + 1])
                if all(any(supports(source, hit) for hit in visible for source in sources) for sources in claim_sources):
                    first_full_evidence = index + 1
                    break
        answerable = bool(claims)
        reply = reply_outcome(raw)
        correct = reply == "answered" and (all(grade["facts"]) if answerable else bool(grade.get("abstained")))
        grounded = correct and len(cited_claims) == len(claims)
        failure = failure_stage(reply, answerable, correct, observations, grounded)
        delivered_claims = sum(map(bool, observations))
        evidence_gap = ("tool_result_missing" if returned_claims < len(claims)
                        else "tool_result_not_in_model_input" if delivered_claims < len(claims) else None)
        usages = [step.get("usage") for step in raw["steps"]]
        token_fields = ["inputTokens", "outputTokens", "cacheReadTokens", "totalTokens"]
        tokens = {field: sum(item.get(field, 0) for item in usages if item) for field in token_fields}
        fixed = [hit for query in report["diagnostic"] if query["id"] == raw["id"] for hit in query["hits"]]
        rows.append({"id": raw["id"], "arm": raw["arm"], "end": raw["end"], "replyOutcome": reply,
                     "failureStage": failure, "stop": raw.get("stop"),
                     "strictRetrievedClaims": sum(any(supports(claim, hit) for hit in observed) for claim in claims),
                     "firstFullEvidenceStep": first_full_evidence,
                     "toolCallsAfterFullEvidence": sum(len(step["calls"]) for step in raw["steps"][first_full_evidence - 1:])
                     if first_full_evidence else None,
                     "answerable": answerable, "answerCorrect": correct, "grounded": grounded,
                     "claims": len(claims), "fixedTop3Claims": sum(any(supports(claim, item) for item in fixed) for claim in claims),
                     "retrievedClaims": delivered_claims, "toolReturnedClaims": returned_claims,
                     "evidenceGap": evidence_gap, "citedClaims": len(cited_claims),
                     "clickableClaims": len(clickable), "reopenedCitations": sum(ref["verified"] for ref in raw["sourceChecks"]),
                     "supportedCitations": supported_citations,
                     "unsupportedCitations": len(seen_citations) - supported_citations + grade.get("unsupportedCitations", 0),
                     "wrongVersion": bool(grade.get("wrongVersion")), "outsideCorpus": bool(grade.get("outsideCorpus")),
                     "unsupportedAnswers": bool(grade.get("unsupportedAnswer")),
                     "requests": len(usages), "usageRecords": sum(item is not None for item in usages),
                     "finalReplyHintSteps": sum(bool(step.get("finalReplyHintApplied")) for step in raw["steps"]),
                     "toolCalls": sum(len(step["calls"]) for step in raw["steps"]), "elapsedMs": raw["elapsedMs"],
                     "settledToolResults": len(raw["results"]), "tokens": tokens, "reviewNote": grade.get("note", "")})
    assert set(grades) == {row["id"] + "/" + row["arm"] for row in rows}
    paired = Counter()
    totals = {}
    for case_id in cases:
        pair = {row["arm"]: row["grounded"] for row in rows if row["id"] == case_id}
        if pair:
            assert set(pair) == {"A", "B"}
            paired["both" if pair["A"] and pair["B"] else "AOnly" if pair["A"] else "BOnly" if pair["B"] else "neither"] += 1
    for arm in ("A", "B"):
        group = [row for row in rows if row["arm"] == arm]
        tokens = {key: sum(row["tokens"][key] for row in group) for key in group[0]["tokens"]}
        passed = sum(row["grounded"] for row in group)
        total = lambda key: sum(row[key] for row in group)
        totals[arm] = {"questions": len(group), "completed": sum(row["end"] == "completed" for row in group),
                       "replyOutcomes": {outcome: sum(row["replyOutcome"] == outcome for row in group)
                                         for outcome in ("answered", "tool_markup", "empty", "failed")},
                       "failureStages": dict(Counter(row["failureStage"] for row in group if row["failureStage"])),
                       "grounded": passed, "answerable": total("answerable"),
                       "correctAnswerable": sum(row["answerCorrect"] and row["answerable"] for row in group),
                       "correctAbstentions": sum(row["answerCorrect"] and not row["answerable"] for row in group),
                       "claims": total("claims"), "retrievedClaims": total("retrievedClaims"), "citedClaims": total("citedClaims"),
                       "toolReturnedClaims": total("toolReturnedClaims"),
                       "evidenceGaps": dict(Counter(row["evidenceGap"] for row in group if row["evidenceGap"])),
                       "clickableClaims": total("clickableClaims"), "reopenedCitations": total("reopenedCitations"),
                       "supportedCitations": total("supportedCitations"),
                       "unsupportedCitations": total("unsupportedCitations"), "wrongVersions": total("wrongVersion"),
                       "outsideCorpus": total("outsideCorpus"), "unsupportedAnswers": total("unsupportedAnswers"),
                       "finalReplyHintSteps": total("finalReplyHintSteps"),
                       "modelRequests": total("requests"), "usageRecords": total("usageRecords"), "toolCalls": total("toolCalls"),
                       "fullEvidenceCases": sum(row["firstFullEvidenceStep"] is not None for row in group),
                       "toolCallsAfterFullEvidence": sum(row["toolCallsAfterFullEvidence"] or 0 for row in group),
                       "medianMs": median(row["elapsedMs"] for row in group), "tokens": tokens,
                       "reportedTokensPerGroundedAnswer": round(tokens["totalTokens"] / passed) if passed else None}
    diagnostic = [row for row in rows if row["arm"] == "B" and row["answerable"]]
    return {"paired": {key: paired[key] for key in ("both", "AOnly", "BOnly", "neither")}, "totals": totals,
            "fixedQueryTop3": {"claims": sum(row["claims"] for row in diagnostic),
                               "matchedClaims": sum(row["fixedTop3Claims"] for row in diagnostic),
                               "allEvidenceCases": sum(row["claims"] == row["fixedTop3Claims"] for row in diagnostic),
                               "answerableCases": len(diagnostic)},
            "backendSearches": report.get("searchRequests", []), "cases": rows, "manifest": report["manifest"],
            "setup": {key: report[key] for key in ("model", "modelLimit", "toolLimit", "comparison") if key in report},
            "equivalentEvidence": equivalent_evidence}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("report", type=Path)
    cli.add_argument("--review", action="store_true")
    cli.add_argument("--grades", type=Path)
    cli.add_argument("--equivalence", type=Path)
    cli.add_argument("--corpus", type=Path)
    cli.add_argument("--output", type=Path)
    args = cli.parse_args()
    report = json.loads(args.report.read_text(encoding="utf-8"))
    if args.review:
        review(report)
    else:
        if report["diagnostic"]:
            if args.corpus is None:
                cli.error("--corpus is required to verify the actual text of each fixed-query hit")
            attach_fixed_passages(report, args.corpus)
        grades = json.loads(args.grades.read_text(encoding="utf-8"))
        equivalence = json.loads(args.equivalence.read_text(encoding="utf-8")) if args.equivalence else None
        output = score(report, grades, equivalence)
        with args.output.open("x", encoding="utf-8") as file:
            file.write(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(output["totals"], ensure_ascii=False))
