"""Replay production combined-keyword queries with two alternative fallback orders."""

import argparse
import json
from collections import Counter
from functools import partial
from hashlib import sha256
from math import log2
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from compare_knowledge_retrieval import LIMIT, evaluate
from eval_asterism_rag_fixed import matches
from replay_knowledge_short_queries import rated
from replay_knowledge_version_scope import LABELLED_FILE

from app.schemas.retrieval import normalized
from app.services.knowledge import CJK_LITERAL, HYPHENATED_WORDS, document_query, fallback_term_candidate
from app.services.knowledge_keyword_search import sqlite_combined_keyword_search


RANK_MODES = ("baseline", "rare_terms", "technical_phrase", "phrase_then_rarity")
MODES = (*RANK_MODES, "api_heading", "rank_and_heading")
UPPER_PHRASE = re.compile(r"\b[A-Z][A-Z0-9_]+(?:\s+[A-Z][A-Z0-9_]+)+\b")
QUALIFIED_API = re.compile(r"(?<![\w.])([a-z][a-z0-9_]*)\.([A-Z][A-Za-z0-9_]*)(?![\w.])")


def legacy_keyword_ranking():
    """Keep past comparisons reproducible through the same API and snapshot path."""
    return patch("app.api.knowledge.sqlite_combined_keyword_search", partial(sqlite_combined_keyword_search, optimize=False))


def upper_phrases(query):
    for match in UPPER_PHRASE.finditer(query):
        words = match.group().lower().split()
        for width in range(2, min(4, len(words)) + 1):
            for first in range(len(words) - width + 1):
                yield " ".join(words[first:first + width]), width


def term_flag(text, joined, term):
    if term in text:
        return 2
    if CJK_LITERAL.fullmatch(term) and term in joined:
        return 1
    if HYPHENATED_WORDS.fullmatch(term) and term.replace("-", " ") in text:
        return 1
    return 0


def rank_fallback(query, passages):
    """Keep the production multi-term eligibility rule and try two candidate orders."""
    _, original_terms = document_query(normalized(query))
    terms = [term for term in original_terms if fallback_term_candidate(term)]
    frequencies, candidates = Counter(), []
    phrases = [(re.compile(r"(?<![a-z0-9_])" + r"\s+".join(map(re.escape, phrase.split())) + r"(?![a-z0-9_])"), width)
               for phrase, width in upper_phrases(query)]
    for item in passages:
        text = normalized(item["text"])
        joined = text.replace("\n\n", " ").replace("\n", "")
        flags = {term: flag for term in terms if (flag := term_flag(text, joined, term))}
        frequencies.update(flags.keys())
        if len(flags) < 2:
            continue
        width = max((width for pattern, width in phrases if pattern.search(text)), default=0)
        candidates.append((item, flags, width))

    def ordinary(row):
        item, flags, _ = row
        return (-len(flags), -sum(flag == 2 for flag in flags.values()), item["filename"], item["chunk"], item["document_id"])

    weights = {term: 1 + log2((1 + len(passages)) / (1 + frequency)) for term, frequency in frequencies.items()}
    rare_order = lambda row: (-sum(weights[term] for term in row[1]), *ordinary(row))
    orders = {"baseline": ordinary, "rare_terms": rare_order, "technical_phrase": lambda row: (-row[2], *ordinary(row)),
              "phrase_then_rarity": lambda row: (-row[2], *rare_order(row))}
    return {mode: [item for item, _, _ in sorted(candidates, key=key)[:LIMIT]] for mode, key in orders.items()}


def adjacent_fragments(hits, allowed):
    """Measure which additional passages are reachable by following existing source references."""
    known = {hit["citation_id"] for hit in hits}
    neighbors = []
    for hit in hits:
        for number in (hit["chunk"] - 1, hit["chunk"] + 1):
            neighbor = allowed.get((hit["document_id"], hit["version"], number))
            if neighbor and (neighbor["section"], neighbor["page"]) == (hit["section"], hit["page"]):
                if neighbor["citation_id"] not in known:
                    known.add(neighbor["citation_id"])
                    neighbors.append(neighbor)
    return neighbors


def api_heading_candidate(query, passages):
    """Probe an explicit package-qualified API name against a unique Go package heading."""
    symbols = set(QUALIFIED_API.findall(query))
    if len(symbols) != 1:
        return None
    package, symbol = symbols.pop()
    sections = {}
    for hit in passages:
        if hit.get("source_product") != "go" or package not in re.split(r"[-_.]", hit["filename"].casefold()):
            continue
        leaf = (hit["section"] or "").rsplit(" / ", 1)[-1]
        if re.match(rf"^(?:type|func)\s+{re.escape(symbol)}(?:\s|$)", leaf):
            key = (hit["document_id"], hit["version"], hit["section"])
            if key not in sections or hit["chunk"] < sections[key]["chunk"]:
                sections[key] = hit
    return next(iter(sections.values())) if len(sections) == 1 else None


def with_anchor(hits, anchor):
    if anchor is None or any(hit["citation_id"] == anchor["citation_id"] for hit in hits):
        return hits
    return [*hits[:LIMIT - 1], anchor]


def replay(report, passages, search, verify):
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    assert all(case["split"] == "development" for case in cases.values())
    rows, turns = [], {}
    for request in report["searchRequests"]:
        assert request["status"] == 200
        case, query = cases[request["id"]], request["query"]
        scope = {key: request[arg] for key, arg in (("source_product", "sourceProduct"), ("source_release", "sourceRelease")) if request.get(arg)}
        assert len(scope) in (0, 2)
        allowed_passages = [hit for hit in passages if all(hit.get(key) == value for key, value in scope.items())]
        actual = search(query, True, source=scope)
        original = actual["matches"]
        retrieval = actual["retrieval"]["mode"]
        variants = dict.fromkeys(RANK_MODES, original)
        if retrieval == "multi_term_coverage":
            variants = rank_fallback(query, allowed_passages)
            assert [hit["citation_id"] for hit in variants["baseline"]] == [hit["citation_id"] for hit in original], query
        anchor = api_heading_candidate(query, allowed_passages)
        variants["api_heading"] = with_anchor(original, anchor)
        variants["rank_and_heading"] = with_anchor(variants["phrase_then_rarity"], anchor)
        output = {mode: rated({"retrieval": {"mode": retrieval}, "matches": hits}, case["claims"], verify)
                  for mode, hits in variants.items()}
        nearby = adjacent_fragments(original, {(hit["document_id"], hit["version"], hit["chunk"]): hit for hit in allowed_passages})
        nearby_claims = [index for index, claim in enumerate(case["claims"]) if any(matches(claim, hit) for hit in nearby)]
        for hit in nearby:
            verify(hit)
        rows.append({"id": case["id"], "arm": request["arm"], "query": query, "scope": scope, "results": output,
                     "apiHeadingCandidate": bool(anchor),
                     "adjacentProbe": {"claims": nearby_claims, "passages": len(nearby),
                                       "textBytes": sum(len(hit["text"].encode()) for hit in nearby)}})
        coverage = turns.setdefault((case["id"], request["arm"]), {mode: set() for mode in (*MODES, "adjacent")})
        for mode in MODES:
            coverage[mode].update(output[mode]["claimRanks"])
        coverage["adjacent"].update(output["baseline"]["claimRanks"])
        coverage["adjacent"].update(nearby_claims)

    answerable = [(cases[key[0]], coverage) for key, coverage in turns.items() if cases[key[0]]["claims"]]
    negatives = [row for row in rows if not cases[row["id"]]["claims"]]
    summary = {mode: {
        "claimsFound": sum(len(coverage[mode]) for _, coverage in answerable),
        "addedClaims": sum(len(coverage[mode] - coverage["baseline"]) for _, coverage in answerable),
        "lostClaims": sum(len(coverage["baseline"] - coverage[mode]) for _, coverage in answerable),
        "fullEvidenceTurns": sum(len(coverage[mode]) == len(case["claims"]) for case, coverage in answerable),
        "negativeQueriesWithCandidates": sum(bool(row["results"][mode]["hits"]) for row in negatives),
    } for mode in MODES}
    adjacency = {
        "claimsFound": sum(len(coverage["adjacent"]) for _, coverage in answerable),
        "addedClaims": sum(len(coverage["adjacent"] - coverage["baseline"]) for _, coverage in answerable),
        "fullEvidenceTurns": sum(len(coverage["adjacent"]) == len(case["claims"]) for case, coverage in answerable),
        "extraPassages": sum(row["adjacentProbe"]["passages"] for row in rows),
        "extraTextBytes": sum(row["adjacentProbe"]["textBytes"] for row in rows),
        "extraPassagesOnNoAnswerQueries": sum(row["adjacentProbe"]["passages"] for row in negatives),
    }
    return {"queries": len(rows), "multiTermQueries": sum(row["results"]["baseline"]["mode"] == "multi_term_coverage" for row in rows),
            "claims": sum(len(case["claims"]) for case, _ in answerable), "answerableTurns": len(answerable),
            "negativeQueries": len(negatives), "summary": summary, "adjacencyUpperBound": adjacency, "rows": rows}


def load_replay_inputs(report_path, snapshot):
    report_bytes = report_path.read_bytes()
    report = json.loads(report_bytes)
    frozen = json.loads((snapshot / "manifest.json").read_bytes())
    assert frozen["documents"] == report["manifest"]["documents"]
    assert all(case in frozen["cases"] for case in report["manifest"]["cases"])
    documents, labels = {}, {}
    for item in frozen["documents"]:
        filename = item["file"]
        payload = (snapshot / "corpus" / filename).read_bytes()
        assert sha256(payload).hexdigest() == item["sha256"]
        product, release = LABELLED_FILE.fullmatch(filename).groups()
        documents[filename] = payload.decode()
        labels[filename] = {"source_product": product, "source_release": release}
    fixture = {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}
    return report, fixture, sha256(report_bytes).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report, fixture, report_hash = load_replay_inputs(args.report, args.snapshot)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), legacy_keyword_ranking():
        with TemporaryDirectory(prefix="asterism-keyword-rank-") as temp:
            result = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify:
                              replay(report, passages, search, verify))
    result.update({"externalCalls": 0, "reportSha256": report_hash})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"}))


if __name__ == "__main__":
    main()
