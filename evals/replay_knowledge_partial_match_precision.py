"""Compare bounded keyword ranking signals against frozen Agent search traces."""

import argparse
from collections import Counter, defaultdict
from functools import partial
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from replay_knowledge_keyword_rank import UPPER_PHRASE, upper_phrases
from app.schemas.retrieval import normalized
from app.services.knowledge import document_query, fallback_term_candidate
from app.services.knowledge_keyword_search import sqlite_combined_keyword_search


ARMS = ("current", "whole_words", "whole_words_definition", "whole_words_phrase_frequency",
        "definition_only", "phrase_frequency_only", "definition_and_phrase_frequency", "targeted")
ASCII_WORD = re.compile(r"[a-z][a-z0-9_-]*")
GO_DEFINITION = re.compile(r"^(?:func\s+(?:\(\*?\w+\)\s+)?|type\s+)([A-Z]\w*)\b")


def bounded_pattern(phrase):
    return re.compile(r"(?<![a-z0-9_])" + r"\s+".join(map(re.escape, phrase.split())) + r"(?![a-z0-9_])")


def ranking(query):
    _, terms = document_query(normalized(query))
    words = {term: bounded_pattern(term) for term in terms if ASCII_WORD.fullmatch(term) and fallback_term_candidate(term)}
    phrases = [(bounded_pattern(phrase), width) for phrase, width in upper_phrases(query)]
    complete_phrases = [(bounded_pattern(match[0].lower()), len(match[0].split()))
                        for match in UPPER_PHRASE.finditer(query) if len(match[0].split()) <= 4]
    package_terms = {term for term in terms if term != "go" and re.fullmatch(r"[a-z][a-z0-9_]*", term)}

    def signals(hit):
        body = normalized(hit["text"])
        matches = [(width, len(pattern.findall(body))) for pattern, width in phrases]
        width = max((width for width, count in matches if count), default=0)
        frequency = max((count for length, count in matches if length == width), default=0)
        leaf = (hit["section"] or "").rsplit(" / ", 1)[-1]
        definition = GO_DEFINITION.match(leaf) if hit.get("source_product") == "go" else None
        heading = bool(definition and normalized(definition[1]) in words)
        targeted_heading = heading and any(
            term != normalized(definition[1]) and re.search(rf"(?:^|[-_.]){re.escape(term)}\.[^.]+$",
                                                           normalized(hit["filename"]))
            for term in package_terms)
        repeats = max((len(pattern.findall(body)) for pattern, size in complete_phrases if size == width), default=0)
        return width, sum(bool(pattern.search(body)) for pattern in words.values()), min(3, frequency), heading, max(
            0, min(3, repeats) - 1), targeted_heading

    return signals


def rerank(current, wide, query):
    baseline = current["matches"]
    if current["retrieval"]["mode"] != "multi_term_coverage" or len(baseline) != 3:
        return dict.fromkeys(ARMS, baseline)
    heading_id = current["retrieval"].get("heading_citation_id")
    reserved = baseline[-1:] if heading_id else []
    choices = [hit for hit in wide["matches"] if hit["citation_id"] != heading_id]
    assert [hit["citation_id"] for hit in choices[:3 - len(reserved)]] == [
        hit["citation_id"] for hit in baseline[:3 - len(reserved)]], query
    signals = ranking(query)
    ranked = [(hit, *signals(hit)) for hit in choices]
    orders = {
        "whole_words": lambda row: (-row[1], -row[2]),
        "whole_words_definition": lambda row: (-row[1], -row[2], -row[4]),
        "whole_words_phrase_frequency": lambda row: (-row[1], -row[2], -row[3]),
        "definition_only": lambda row: (-row[1], -row[4]),
        "phrase_frequency_only": lambda row: (-row[1], -row[3]),
        "definition_and_phrase_frequency": lambda row: (-row[1], -row[3], -row[4]),
        "targeted": lambda row: (-row[1], -row[5], -row[6]),
    }
    return {"current": baseline, **{
        arm: [row[0] for row in sorted(ranked, key=key)[:3 - len(reserved)]] + reserved for arm, key in orders.items()
    }}


def replay(queries, search, verify, cap, verify_production):
    coverage = {arm: defaultdict(set) for arm in ARMS}
    stats = {arm: Counter(passages=0, negativeQueries=0, negativePassages=0, expectedHitQueries=0,
                          rank1ExpectedQueries=0, anchoredPassages=0) for arm in ARMS}
    counts = {}
    changes = []
    production_differences = []
    for turn, query, claims, scope in queries:
        counts[turn] = len(claims)
        with patch("app.api.knowledge.sqlite_combined_keyword_search",
                   partial(sqlite_combined_keyword_search, precision_ranking=False)):
            response = search(query, True, source=scope, language_hints=True)
            wide = response
            if response["retrieval"]["mode"] == "multi_term_coverage" and len(response["matches"]) == 3:
                with patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", cap):
                    wide = search(query, True, source=scope, language_hints=True)
        results = rerank(response, wide, query)
        if verify_production:
            actual = search(query, True, source=scope, language_hints=True)
            if actual["matches"] != results["targeted"] or actual["retrieval"] != response["retrieval"]:
                production_differences.append({"id": turn[0], "query": query, "scope": scope,
                                               "currentMode": response["retrieval"]["mode"],
                                               "productionMode": actual["retrieval"]["mode"]})
            results["production"] = actual["matches"]
            coverage.setdefault("production", defaultdict(set))
            stats.setdefault("production", Counter())
        all_results = {}
        for arm, hits in results.items():
            for hit in hits:
                verify(hit)
                assert all(hit[key] == value for key, value in scope.items())
            hit_claims = [{index for index, claim in enumerate(claims) if supports(claim, hit)} for hit in hits]
            found = set().union(*hit_claims)
            coverage[arm][turn].update(found)
            stats[arm].update(passages=len(hits), negativeQueries=int(not claims and bool(hits)),
                              negativePassages=0 if claims else len(hits), expectedHitQueries=int(bool(found)),
                              rank1ExpectedQueries=int(bool(hit_claims and hit_claims[0])),
                              anchoredPassages=sum(map(bool, hit_claims)))
            all_results[arm] = {"references": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits],
                                "claims": [sorted(facts) for facts in hit_claims]}
        if any(results != all_results["current"] for results in all_results.values()):
            changes.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope, "results": all_results})
    return {"queries": len(queries), "expectedClaims": sum(counts.values()),
            "productionDifferences": production_differences, "arms": {
        arm: {**stats[arm], "foundClaims": sum(map(len, coverage[arm].values())),
              "lostClaims": sum(len(expected - coverage[arm][turn]) for turn, expected in coverage["current"].items()),
              "completeEvidenceTurns": sum(count > 0 and len(coverage[arm][turn]) == count for turn, count in counts.items())}
        for arm in coverage}, "changes": changes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--verify-production", action="store_true", help="Also check the production SQL ranking via HTTP.")
    args = parser.parse_args()
    fixture, queries, manifest_sha, fingerprints = load_corpus_and_queries(args)
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}),
          patch("app.services.knowledge_keyword_search.exact_go_symbol", return_value=None),
          TemporaryDirectory() as tmp):
        result = evaluate(fixture, Path(tmp), None, keyword_trial=lambda passages, search, verify: {
            group: replay(rows, search, verify, len(passages), args.verify_production) for group, rows in queries.items()})
    result.update(externalCalls=0, manifestSha256=manifest_sha, fingerprints=fingerprints)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    arms = ("current", "targeted", "production") if args.verify_production else ARMS
    print(json.dumps({group: {arm: result[group]["arms"][arm]["foundClaims"] for arm in arms} for group in queries}))


if __name__ == "__main__":
    main()
