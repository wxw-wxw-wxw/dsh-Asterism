"""Measure whether body-term proximity helps break ties in Knowledge keyword search."""

import argparse
from collections import Counter, defaultdict
from itertools import groupby
import json
from math import log2
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unicodedata import normalize
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_keyword_rank import term_flag
from replay_knowledge_partial_match_precision import GO_DEFINITION, ranking
from app.schemas.retrieval import normalized
from app.services.knowledge import CJK_LITERAL, document_query, fallback_term_candidate


ARMS = ("current", "exact_only", "exact_and_partial", "exact_go_heading")
MAX_SPAN = 120
WORD = re.compile(r"[a-z0-9][a-z0-9_.-]*")


def compactness(body, terms):
    """Return density only for complete terms that fit together within a paragraph."""
    best = (0, 0)
    patterns = [(rf"(?<![a-z0-9_]){re.escape(term)}(?![a-z0-9_])" if WORD.fullmatch(term) else re.escape(term))
                for term in terms]
    for paragraph in re.split(r"\n\s*\n", body):
        events = sorted((match.start(), match.end(), index) for index, pattern in enumerate(patterns)
                        for match in re.finditer(pattern, paragraph))
        for start, _, _ in events:
            seen = set()
            for left, end, index in events:
                if left < start:
                    continue
                if left - start >= MAX_SPAN:
                    break
                if end - start <= MAX_SPAN and index not in seen:
                    seen.add(index)
                    if len(seen) >= 2:
                        best = max(best, (len(seen), start - end))
    return best


def score_tuple(query, hits, mode):
    phrase, terms = document_query(normalized(query))
    text = {hit["citation_id"]: normalized(hit["text"]) for hit in hits}
    if mode == "exact":
        def primary(hit):
            body = text[hit["citation_id"]]
            joined = body.replace("\n\n", " ").replace("\n", "")
            return 8 * (phrase in body) + sum(term_flag(body, joined, term) for term in terms)

    else:
        terms = tuple(term for term in terms if fallback_term_candidate(term))
        frequencies = Counter()
        for body in text.values():
            joined = body.replace("\n\n", " ").replace("\n", "")
            frequencies.update(term for term in terms if term_flag(body, joined, term))
        signal = ranking(query)

        def primary(hit):
            body = text[hit["citation_id"]]
            joined = body.replace("\n\n", " ").replace("\n", "")
            flags = {term: term_flag(body, joined, term) for term in terms}
            rarity = sum(1 + log2((len(hits) + 1) / (frequencies[term] + 1)) for term in terms if flags[term])
            width, _, _, _, repeats, definition = signal(hit)
            return width, repeats, definition, round(rarity, 10), sum(value > 0 for value in flags.values()), sum(
                value == 2 for value in flags.values())

    # Keep short technical names in exact mode, while dropping punctuation-only tokens.
    body_terms = [term for term in terms if WORD.fullmatch(term) or CJK_LITERAL.fullmatch(term)]

    def proximity(hit):
        return compactness(text[hit["citation_id"]], body_terms)

    return primary, proximity


def explicit_go_heading(query):
    raw = normalize("NFKC", query)
    _, terms = document_query(normalized(raw))
    symbols = {word for word in raw.strip(" ?!。！").split() if re.fullmatch(r"[A-Z][A-Za-z0-9]+", word)
               and any(letter.islower() for letter in word) and any(letter.isupper() for letter in word[1:])}
    symbol = next(iter(symbols)) if len(symbols) == 1 else None
    package_names = [re.escape(term) for term in terms if term != "go" and term != normalized(symbol or "")
                     and re.fullmatch(r"[a-z][a-z0-9_]*", term)]
    if not symbol or not package_names:
        return lambda _: False
    package = re.compile(rf"(?:^|[-_.])(?:{'|'.join(package_names)})\.[^.]+$")

    def match(hit):
        section = (hit["section"] or "").rsplit(" / ", 1)[-1]
        heading = GO_DEFINITION.match(section)
        return bool(hit.get("source_product") == "go" and heading and heading[1] == symbol
                    and package.search(normalized(hit["filename"])))

    return match


def rerank(query, baseline, wide, passages):
    mode = baseline["retrieval"]["mode"]
    old = baseline["matches"]
    all_candidates = wide["matches"]
    heading = baseline["retrieval"].get("heading_citation_id")
    if heading or len(old) != 3 or len(document_query(normalized(query))[1]) < 2:
        return old, old
    assert all_candidates[:3] == old, query
    # Rank only within contiguous ties. Use all current in-scope passages for the production term frequencies.
    primary, proximity = score_tuple(query, passages, mode)
    output = []
    go_order = []
    go_heading = explicit_go_heading(query)
    for _, group in groupby(all_candidates, key=primary):
        ties = list(group)
        output.extend(sorted(ties, key=proximity, reverse=True))
        if mode == "exact":
            go_order.extend(sorted(ties, key=go_heading, reverse=True))
        if len(output) >= 3:
            break
    return output[:3], go_order[:3] if mode == "exact" else old


def replay(rows, passages, search, verify, verify_production):
    arms = (*ARMS, "production") if verify_production else ARMS
    totals = {arm: Counter() for arm in arms}
    coverage = {arm: defaultdict(set) for arm in arms}
    changes = []
    production_differences = []
    modes = Counter()
    for turn, query, claims, scope in rows:
        with patch("app.services.knowledge_keyword_search.exact_go_symbol", return_value=None):
            baseline = search(query, True, source=scope, language_hints=True)
            mode = baseline["retrieval"]["mode"]
            modes[mode] += 1
            original = baseline["matches"]
            selected = go_order = original
            if mode in {"exact", "multi_term_coverage"} and len(original) == 3 and len(query.split()) >= 2:
                scoped = [hit for hit in passages if all(hit.get(key) == value for key, value in scope.items())]
                with (patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", len(scoped)),
                      patch("app.api.knowledge.PROMPT_SEARCH_LIMIT", len(scoped))):
                    wide = search(query, True, source=scope, language_hints=True)
                selected, go_order = rerank(query, baseline, wide, scoped)
        variants = {"current": original, "exact_only": selected if mode == "exact" else original,
                    "exact_and_partial": selected, "exact_go_heading": go_order}
        if verify_production:
            actual = search(query, True, source=scope, language_hints=True)
            variants["production"] = actual["matches"]
            if actual["matches"] != go_order or actual["retrieval"] != baseline["retrieval"]:
                production_differences.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope,
                                               "currentMode": mode, "productionMode": actual["retrieval"]["mode"]})
        snapshots = {}
        for arm, hits in variants.items():
            assert len(hits) == len(original)
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            evidence = [[n for n, claim in enumerate(claims) if supports(claim, hit)] for hit in hits]
            coverage[arm][turn].update(n for support in evidence for n in support)
            totals[arm].update(rank1=int(bool(evidence and evidence[0])), negativeChanges=0 if claims else int(hits != original),
                               negativeNewPassages=0 if claims else sum(hit not in original for hit in hits))
            snapshots[arm] = {"support": evidence, "refs": [[hit["filename"], hit["start_line"], hit["end_line"]]
                                                           for hit in hits]}
        if any(hits != original for hits in variants.values()):
            changes.append({"id": turn[0], "arm": turn[1], "query": query, "mode": mode, "arms": snapshots})
    return {"queries": len(rows), "modes": dict(modes), "arms": {
        arm: {**totals[arm], "factsFound": sum(map(len, coverage[arm].values())),
              "factsLost": sum(len(prior - coverage[arm][turn]) for turn, prior in coverage["current"].items())}
        for arm in arms}, "changes": changes, "productionDifferences": production_differences}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--verify-production", action="store_true")
    parser.add_argument("--default-keyword", action="store_true", help="Use the normal keyword route instead of combined ranking.")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    manifest = json.loads((args.snapshot / "manifest.json").read_bytes())
    for split in ("development", "holdout"):
        groups["curated_" + split] = [((case["id"], "curated"), query, case["claims"], {})
                                     for case in manifest["cases"] if case["split"] == split for query in case["queries"]]
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0" if args.default_keyword else "1",
             "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify: {
            group: replay(rows, passages, search, verify, args.verify_production) for group, rows in groups.items()})
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints=fingerprints)
    if args.default_keyword:
        report["keywordMode"] = "default"
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: report[group]["arms"] for group in groups}))


if __name__ == "__main__":
    main()
