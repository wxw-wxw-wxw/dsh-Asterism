"""Diagnose missed facts against widened result windows of the existing SQLite selector."""

import argparse
from collections import Counter, defaultdict
from functools import partial
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid5

from compare_knowledge_retrieval import evaluate
from eval_asterism_rag_fixed import matches
from replay_knowledge_keyword_rank import load_replay_inputs, term_flag
from replay_knowledge_short_queries import rated
from verify_knowledge_keyword_ranking import DOCUMENT_ID_NAMESPACE

from app.schemas.retrieval import normalized
from app.services.knowledge import document_query, fallback_term_candidate
from app.services.knowledge_keyword_search import sqlite_combined_keyword_search


SENTENCE_BOUNDARY = re.compile(r"\n|(?<=[.!?])[ \t]+(?=[A-Z\"`])|(?<=[。！？])[ \t]*(?=\S)")


def scoped(hit, scope):
    return all(hit.get(key) == value for key, value in scope.items())


def evidence_position(claim, hits):
    return next((position for position, hit in enumerate(hits, 1) if matches(claim, hit)), None)


def matching_terms(terms, text):
    body = normalized(text)
    joined = body.replace("\n\n", " ").replace("\n", "")
    return [term for term in terms if term_flag(body, joined, term)]


def search_terms(query):
    _, terms = document_query(normalized(query))
    return [term for term in terms if fallback_term_candidate(term)]


def excerpt_spans(text, sentences):
    boundary = SENTENCE_BOUNDARY if sentences else re.compile("\n")
    first = 0
    for marker in boundary.finditer(text):
        if first < marker.start() and text[first:marker.start()].strip():
            yield first, marker.start()
        first = marker.end()
    if text[first:].strip():
        yield first, len(text)


def source_excerpt(hit, terms, maximum_bytes, *, sentences):
    """Select one contiguous original excerpt with verifiable line bounds."""
    original = hit["text"]
    if len(original.encode()) <= maximum_bytes:
        return hit
    if original.count("\n") != hit["end_line"] - hit["start_line"]:
        return None
    best_score = (0, 0)
    best = None
    spans = list(excerpt_spans(original, sentences))
    for index, (first, _) in enumerate(spans):
        for _, last in spans[index:]:
            text = original[first:last]
            byte_count = len(text.encode())
            if byte_count > maximum_bytes:
                break
            terms_found = len(matching_terms(terms, text))
            score = (terms_found, byte_count)
            if terms_found and score > best_score:
                best_score = score
                best = {**hit, "text": text, "start_line": hit["start_line"] + original.count("\n", 0, first),
                        "end_line": hit["start_line"] + original.count("\n", 0, last)}
    return best


def expand_with_excerpts(original, wider, query, maximum_bytes, verify, *, sentences):
    seen = {hit["citation_id"] for hit in original}
    terms = search_terms(query)
    extra = []
    for hit in wider:
        if hit["citation_id"] in seen:
            continue
        verify(hit)
        if excerpt := source_excerpt(hit, terms, maximum_bytes, sentences=sentences):
            assert len(excerpt["text"].encode()) <= maximum_bytes and excerpt["text"] in hit["text"]
            lines = hit["text"].split("\n")
            assert excerpt["text"] in "\n".join(lines[excerpt["start_line"] - hit["start_line"]:
                                                       excerpt["end_line"] - hit["start_line"] + 1])
            extra.append(excerpt)
    return [*original, *extra[:4]]


def without_seen_passages(original, ranked, known):
    if not any(hit["citation_id"] in known for hit in original):
        return original
    remaining = [hit for hit in original if hit["citation_id"] not in known]
    excluded = known | {hit["citation_id"] for hit in remaining}
    remaining.extend(hit for hit in ranked if hit["citation_id"] not in excluded)
    return remaining[:3]


def repeated_passages(report, by_case, lookup_table):
    summaries = {}
    for policy in ("original", "visible_only", "all_earlier_calls_upper_bound"):
        totals = Counter()
        for raw in report["results"]:
            key = raw["id"], raw["arm"]
            todo = list(lookup_table.get(key, ()))
            claims = by_case[key[0]]["claims"]
            calls, covered = {}, set()
            for step in raw["steps"]:
                visible = {hit["citation_id"] for call_id in step["receivedResults"] for hit in calls.get(call_id, [])}
                for call in step["calls"]:
                    if call["name"] != "knowledge_search":
                        continue
                    matching = [index for index, lookup in enumerate(todo) if lookup[0] == call["args"].get("query")]
                    if not matching:
                        continue
                    assert len(matching) == 1, (key, call["args"])
                    _, original, ranked = todo.pop(matching[0])
                    known = visible if policy != "all_earlier_calls_upper_bound" else {
                        hit["citation_id"] for prior in calls.values() for hit in prior}
                    candidates = original if policy == "original" else without_seen_passages(original, ranked, known)
                    calls[call["id"]] = candidates
                    totals["queries"] += 1
                    totals["queriesWithVisibleEarlierEvidence"] += bool(visible)
                    totals["changedQueries"] += candidates != original
                    totals["bodyBytes"] += sum(len(hit["text"].encode()) for hit in candidates)
                    covered.update(index for index, claim in enumerate(claims) if evidence_position(claim, candidates) is not None)
            assert not todo, key
            totals["claims"] += len(covered)
        summaries[policy] = dict(totals)
    return summaries


def audit(cases, baseline_rows, passages, search, verify, *, windows=(), repeated_report=None, excerpts=False):
    by_case = {case["id"]: case for case in cases}
    missing = defaultdict(list)
    visible = defaultdict(set)
    excerpt_sizes = (384, 768) if excerpts else ()
    excerpt_methods = {f"{style}_{size}": (sentences, size)
                       for style, sentences in (("excerpt", False), ("sentence_excerpt", True)) for size in excerpt_sizes}
    groups = (*windows, "multi_only", "mixed_language_multi_only", *excerpt_methods) if windows else ()
    window_coverage = {limit: defaultdict(set) for limit in groups}
    window_totals = {limit: Counter() for limit in groups}
    lookup_table = defaultdict(list)
    for row in baseline_rows:
        case = by_case[row["id"]]
        query, scope = row["query"], row["scope"]
        previous = row["results"]["optimized"]
        response = search(query, True, source=scope, language_hints=True)
        assert json.loads(json.dumps(rated(response, case["claims"], verify))) == previous, query
        turn = (row["id"], row["arm"])
        visible[turn].update(map(int, previous["claimRanks"]))
        window_candidates = {}
        for limit in windows:
            with patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", limit):
                candidates = response["matches"] if limit == 3 else search(query, True, source=scope, language_hints=True)["matches"]
            assert len(candidates) <= limit and all(scoped(hit, scope) for hit in candidates)
            window_candidates[limit] = candidates
        if windows:
            multi = previous["mode"] == "multi_term_coverage" and len(window_candidates[3]) == 3
            mixed_language = re.search(r"[\u3400-\u9fff]", query) and re.search(r"[a-zA-Z]", query)
            window_candidates["multi_only"] = window_candidates[7 if multi else 3]
            window_candidates["mixed_language_multi_only"] = window_candidates[7 if multi and mixed_language else 3]
            for method, (sentences, size) in excerpt_methods.items():
                original = window_candidates[3]
                window_candidates[method] = (expand_with_excerpts(original, window_candidates[7], query, size, verify, sentences=sentences)
                                             if multi and mixed_language else original)
        for limit, candidates in window_candidates.items():
            window_coverage[limit][turn].update(index for index, claim in enumerate(case["claims"])
                                                if evidence_position(claim, candidates) is not None)
            body_bytes = sum(len(hit["text"].encode()) for hit in candidates)
            window_totals[limit].update({"passages": len(candidates), "bodyBytes": body_bytes,
                                         "noAnswerPassages": 0 if case["claims"] else len(candidates),
                                         "expandedQueries": len(candidates) > 3})
            window_totals[limit]["maxBodyBytes"] = max(window_totals[limit]["maxBodyBytes"], body_bytes)
        with patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", len(passages)):
            # Exercise the same FastAPI entry point, source filters and SQLite ranking with an isolated result cap.
            wide = search(query, True, source=scope, language_hints=True)["matches"]
        assert all(scoped(hit, scope) for hit in wide)
        if repeated_report:
            lookup_table[turn].append((query, response["matches"], wide))
        for index, claim in enumerate(case["claims"]):
            if str(index) in previous["claimRanks"]:
                continue
            gold = [hit for hit in passages if matches(claim, hit)]
            assert gold, (case["id"], index)
            available = [hit for hit in gold if scoped(hit, scope)]
            rank = evidence_position(claim, wide)
            terms = max((matching_terms(search_terms(query), hit["text"]) for hit in available), key=len, default=[])
            if rank is not None and rank <= 3:
                assert row["headingAppended"], (case["id"], query, rank)
                reason = "displaced_by_api_heading"
            elif rank is not None:
                reason = "beyond_top_three"
            elif not available:
                reason = "outside_scope"
            elif previous["mode"] == "exact" and len(terms) >= 2:
                reason = "exact_match_preempts_partial"
            else:
                reason = "not_selected_by_keyword_rules"
            missing[(turn, index)].append({"query": query, "scope": scope, "mode": previous["mode"], "reason": reason,
                                          "rankWithWiderWindow": rank, "literalTermsInEvidence": terms})

    results = []
    priority = ("displaced_by_api_heading", "beyond_top_three", "exact_match_preempts_partial", "not_selected_by_keyword_rules", "outside_scope")
    for (turn, index), searches in missing.items():
        if index in visible[turn]:
            continue
        case_id, arm = turn
        reasons = {query["reason"] for query in searches}
        claim = by_case[case_id]["claims"][index]
        results.append({"case": case_id, "arm": arm, "claimIndex": index, "file": claim["file"], "line": claim["line"],
                        "reason": next(reason for reason in priority if reason in reasons), "queries": searches})
    sensitivity = {limit: {**window_totals[limit], "claims": sum(map(len, coverage.values())),
                          "lostExistingClaims": sum(len(visible[turn] - found) for turn, found in coverage.items()),
                          "fullyCovered": sum(bool(by_case[turn[0]]["claims"]) and len(found) == len(by_case[turn[0]]["claims"])
                                              for turn, found in coverage.items())} for limit, coverage in window_coverage.items()}
    return {"summary": dict(Counter(row["reason"] for row in results)), "misses": results,
            **({"windowSensitivity": sensitivity} if windows else {}),
            **({"repeatedPassages": repeated_passages(repeated_report, by_case, lookup_table)} if repeated_report else {})}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("independent", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("ranking_report", type=Path)
    parser.add_argument("--dataset", choices=("independent", "historical"), default="independent")
    parser.add_argument("--windows", action="store_true", help="Compare result count against exact returned passage body bytes.")
    parser.add_argument("--deduplicate", action="store_true", help="Try filling slots already visible to the same model turn.")
    parser.add_argument("--excerpts", action="store_true", help="Compare bounded literal excerpts for extra keyword candidates.")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report, fixture, report_hash = load_replay_inputs(args.independent, args.snapshot)
    ranking_bytes = args.ranking_report.read_bytes()
    ranked = json.loads(ranking_bytes)
    assert ranked[args.dataset + "Sha256"] == report_hash and ranked["documentIdNamespace"] == DOCUMENT_ID_NAMESPACE
    assert all(case["split"] == "development" for case in report["manifest"]["cases"])
    baseline = ranked[args.dataset]
    ids = [uuid5(NAMESPACE_URL, DOCUMENT_ID_NAMESPACE + name) for name in fixture["documents"]]
    trial = partial(audit, report["manifest"]["cases"], baseline["rows"],
                    windows=(3, 4, 5, 7) if args.windows or args.excerpts else (),
                    repeated_report=report if args.deduplicate else None, excerpts=args.excerpts)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), TemporaryDirectory() as temp:
        with patch("app.api.knowledge.uuid4", side_effect=ids):
            result = evaluate(fixture, Path(temp), None, keyword_trial=trial)
    assert result["current_passages"] == baseline["current_passages"]
    assert len(result["misses"]) == baseline["claims"] - baseline["summary"]["optimized"]["claimsFound"]
    result.update({"dataset": args.dataset, "rankingSha256": sha256(ranking_bytes).hexdigest(),
                   "fixedQueries": len(baseline["rows"]), "externalCalls": 0})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"misses": result["summary"], "windows": result.get("windowSensitivity"),
                      "repeatedPassages": result.get("repeatedPassages")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
