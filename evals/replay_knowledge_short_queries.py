"""Replay empty DSH Knowledge queries with two deterministic reductions on the frozen English corpus."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from compare_knowledge_retrieval import LIMIT, evaluate, project_hit
from eval_asterism_rag_fixed import matches


HAN = re.compile(r"[\u3400-\u9fff\uf900-\ufaff\U00020000-\U000323af]+")
TECHNICAL = re.compile(r"[0-9./_-]|(?<=[A-Za-z])[A-Z]")
MAX_TERMS = 4
MODES = ("baseline", "strip_han", "technical_short")


def reduce_queries(query):
    stripped = " ".join(HAN.sub(" ", query).split())
    if not re.search(r"[A-Za-z]", stripped):
        return query, query
    unique = {}
    for term in stripped.split():
        unique.setdefault(term.casefold(), term)
    terms = list(unique.values())
    protected = {index for index, term in enumerate(terms) if TECHNICAL.search(term)}
    if len(protected) > MAX_TERMS:
        return stripped, stripped
    for index in range(len(terms)):
        if len(protected) >= MAX_TERMS:
            break
        protected.add(index)
    return stripped, " ".join(terms[index] for index in sorted(protected))


def archived_turns(report, frozen):
    assert report["manifest"]["documents"] == frozen["documents"]
    cases = {case["id"]: case for case in frozen["cases"] if case["split"] == "development"}
    selected = report["manifest"]["cases"]
    assert len({case["id"] for case in selected}) == 8
    assert all(cases[case["id"]] == case for case in selected)
    expected = {(case["id"], arm) for case in selected for arm in ("A", "B")}
    assert len(report["results"]) == len(expected)
    assert {(row["id"], row["arm"]) for row in report["results"]} == expected
    assert len(report["searchRequests"]) == 2 * len(expected)
    assert report["comparison"]["knowledgeSearchLimit"] == 2
    assert report["comparison"]["candidatesPerQuery"] == LIMIT
    for row in report["results"]:
        assert row["knowledge"]
        calls = {call["id"]: call["args"]["query"] for step in row["steps"] for call in step["calls"]
                 if call["name"] == "knowledge_search"}
        archived = []
        for result in row["results"]:
            output = json.loads(result["text"])
            if output["status"] not in ("ok", "empty"):
                continue
            archived.append((calls[result["id"]], output["data"]["matches"]))
        sent = [entry for entry in report["searchRequests"] if (entry["id"], entry["arm"]) == (row["id"], row["arm"])]
        assert len(archived) == len(sent) == 2 and all(entry["status"] == 200 for entry in sent)
        assert Counter(query for query, _ in archived) == Counter(entry["query"] for entry in sent)
        yield cases[row["id"]], row["arm"], archived


def rated(output, claims, verify_hit):
    assert output.get("http_status") is None
    hits = output["matches"]
    assert len(hits) <= LIMIT
    for hit in hits:
        verify_hit(hit)
    ranks = {index: next((rank for rank, hit in enumerate(hits, 1) if matches(claim, hit)), None)
             for index, claim in enumerate(claims)}
    return {"mode": output["retrieval"]["mode"], "hits": [{**project_hit(hit), "startLine": hit["start_line"],
            "endLine": hit["end_line"]} for hit in hits], "claimRanks": {index: rank for index, rank in ranks.items() if rank}}


def replay(turns, passages, search, verify_hit, *, compare_combined=False):
    modes = (*MODES, "combined") if compare_combined else MODES
    rows = []
    for case, arm, archived in turns:
        claims = case["claims"]
        assert all(any(matches(claim, hit) for hit in passages) for claim in claims)
        slots = []
        for query, live_hits in archived:
            baseline = rated(search(query, True), claims, verify_hit)
            assert bool(baseline["hits"]) == bool(live_hits), (case["id"], arm, query)
            alternatives = reduce_queries(query) if not live_hits else (query, query)
            results = {query: baseline}
            for adjusted in alternatives:
                if adjusted not in results:
                    results[adjusted] = rated(search(adjusted, True), claims, verify_hit)
            variants = {mode: {"query": q, **results[q]} for mode, q in zip(MODES, (query, *alternatives), strict=True)}
            if compare_combined:
                with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}):
                    variants["combined"] = {"query": query, **rated(search(query, True), claims, verify_hit)}
            slots.append({"historicallyEmpty": not live_hits, "variants": variants})
        coverage = {mode: sorted({claim for slot in slots for claim in slot["variants"][mode]["claimRanks"]})
                    for mode in modes}
        live_coverage = [index for index, claim in enumerate(claims)
                         if any(matches(claim, hit) for _, hits in archived for hit in hits)]
        rows.append({"id": case["id"], "origin": arm, "claims": len(claims), "liveCoverage": live_coverage,
                     "coverage": coverage, "slots": slots})

    empty = [slot for row in rows for slot in row["slots"] if slot["historicallyEmpty"]]
    negatives = [row for row in rows if not row["claims"]]
    summary = {}
    for mode in modes:
        summary[mode] = {
            "attemptedRewrites": sum(slot["variants"][mode]["query"] != slot["variants"]["baseline"]["query"] for slot in empty),
            "emptySlotsWithCandidates": sum(bool(slot["variants"][mode]["hits"]) for slot in empty),
            "emptySlotsWithEvidence": sum(bool(slot["variants"][mode]["claimRanks"]) for slot in empty),
            "claimsCovered": sum(len(row["coverage"][mode]) for row in rows),
            "claimsAddedComparedToBaseline": sum(len(set(row["coverage"][mode]) - set(row["coverage"]["baseline"])) for row in rows),
            "claimsLostComparedToBaseline": sum(len(set(row["coverage"]["baseline"]) - set(row["coverage"][mode])) for row in rows),
            "fullyCoveredTurns": sum(len(row["coverage"][mode]) == row["claims"] for row in rows if row["claims"]),
            "noAnswerTurnsWithCandidates": sum(any(slot["variants"][mode]["hits"] for slot in row["slots"]) for row in negatives),
            "additionalNoAnswerCandidates": sum(len(slot["variants"][mode]["hits"]) for row in negatives
                                                for slot in row["slots"] if slot["historicallyEmpty"]),
        }
    return {"externalCalls": 0, "eligibleEmptySlots": len(empty), "turns": len(rows),
            "answerableTurns": len(rows) - len(negatives), "noAnswerTurns": len(negatives),
            "claims": sum(row["claims"] for row in rows), "archivedClaimsCovered": sum(len(row["liveCoverage"]) for row in rows),
            "summary": summary, "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--compare-combined", action="store_true", help="Run the existing combined SQLite path on the unchanged queries")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report_bytes = args.report.read_bytes()
    frozen = json.loads((args.snapshot / "manifest.json").read_bytes())
    turns = list(archived_turns(json.loads(report_bytes), frozen))
    bodies = {}
    for document in frozen["documents"]:
        name = document["file"]
        payload = (args.snapshot / "corpus" / name).read_bytes()
        assert sha256(payload).hexdigest() == document["sha256"], name
        bodies[name] = payload.decode()
    fixture = {"documents": bodies, "old_versions": {}, "cases": []}
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0"}):
        with TemporaryDirectory(prefix="asterism-short-query-") as directory:
            result = evaluate(fixture, Path(directory), None,
                              keyword_trial=lambda passages, search, verify:
                              replay(turns, passages, search, verify, compare_combined=args.compare_combined))
    result.update({"liveReportSha256": sha256(report_bytes).hexdigest(), "documents": frozen["documents"],
                   "maxShortTerms": MAX_TERMS, "candidateLimit": LIMIT, "holdoutQueriesRun": 0})
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps(result["summary"], ensure_ascii=False))


if __name__ == "__main__":
    main()
