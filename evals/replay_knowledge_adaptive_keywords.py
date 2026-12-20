"""Compare gated combined keyword fallback against both existing prompt routes."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_keyword_rank import upper_phrases
from app.schemas.retrieval import normalized


ARMS = ("default", "combined", "empty_then_combined", "empty_then_anchor", "empty_then_agree")
LITERAL = re.compile(r"[a-z][a-z0-9_.-]{3,}")


def anchor_matches(query, result):
    """Keep citations that contain the longest explicitly typed uppercase phrase or a resolved Go declaration."""
    phrases = list(upper_phrases(query))
    width = max((size for _, size in phrases), default=0)
    phrase_patterns = [re.compile(r"(?<![a-z0-9_])" + r"\s+".join(map(re.escape, phrase.split())) + r"(?![a-z0-9_])")
                       for phrase, size in phrases if size == width]
    heading = result["retrieval"].get("heading_citation_id")
    return [hit for hit in result["matches"] if hit["citation_id"] == heading
            or any(pattern.search(normalized(hit["text"])) for pattern in phrase_patterns)]


def agreeing_matches(query, result):
    """Require two candidates to share at least two complete query terms within one source document."""
    words = {term for term in normalized(query).split() if LITERAL.fullmatch(term)}
    patterns = [(term, re.compile(rf"(?<![a-z0-9_]){re.escape(term)}(?![a-z0-9_])")) for term in words]
    support = defaultdict(list)
    for hit in result["matches"]:
        text = normalized(hit["text"])
        terms = {term for term, pattern in patterns if pattern.search(text)}
        if len(terms) >= 2:
            support[(hit["document_id"], hit["version"])].append((hit, terms))
    accepted = {hit["citation_id"] for group in support.values() for hit, terms in group
                if any(other != hit and len(other_terms & terms) >= 2 for other, other_terms in group)}
    return [hit for hit in result["matches"] if hit["citation_id"] in accepted]


def replay(rows, search, verify):
    coverage = {arm: defaultdict(set) for arm in ARMS}
    totals = {arm: Counter() for arm in ARMS}
    claim_counts = {turn: len(claims) for turn, _, claims, _ in rows}
    changes = []
    for turn, query, claims, scope in rows:
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0"}):
            default = search(query, True, source=scope, language_hints=True)
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}):
            combined = search(query, True, source=scope, language_hints=True)
        old = default["matches"]
        is_fallback = combined["retrieval"]["mode"] in {"api_heading", "multi_term_coverage"}
        adaptive = not old and is_fallback
        results = {"default": old, "combined": combined["matches"],
                   "empty_then_combined": combined["matches"] if adaptive else old,
                   "empty_then_anchor": anchor_matches(query, combined) if adaptive else old,
                   "empty_then_agree": agreeing_matches(query, combined) if adaptive else old}
        outputs = {}
        for arm, hits in results.items():
            assert len(hits) <= 3
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            facts_at_rank = [{i for i, claim in enumerate(claims) if supports(claim, hit)} for hit in hits]
            facts = set().union(*facts_at_rank)
            coverage[arm][turn].update(facts)
            totals[arm].update(passages=len(hits), textBytes=sum(len(hit["text"].encode()) for hit in hits),
                               rank1=int(bool(facts_at_rank and facts_at_rank[0])),
                               negativeQueries=int(not claims and bool(hits)), negativePassages=0 if claims else len(hits),
                               negativeNew=0 if claims else sum(hit not in old for hit in hits))
            outputs[arm] = {"facts": sorted(facts), "references": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
        if any(hits != old for hits in results.values()):
            changes.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope, "expectedFacts": len(claims),
                            "defaultMode": default["retrieval"]["mode"], "combinedMode": combined["retrieval"]["mode"], "arms": outputs})
    return {"queries": len(rows), "expectedFacts": sum(claim_counts.values()), "changes": changes, "arms": {
        arm: {**total, "factsFound": sum(map(len, coverage[arm].values())),
              "factsAdded": sum(len(found - coverage["default"][turn]) for turn, found in coverage[arm].items()),
              "factsLost": sum(len(found - coverage[arm][turn]) for turn, found in coverage["default"].items())}
        for arm, total in totals.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--contrast", type=Path, help="Include separately frozen in-scope and no-answer contrast cases.")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    manifest = json.loads((args.snapshot / "manifest.json").read_bytes())
    for split in ("development", "holdout"):
        groups["curated_" + split] = [((case["id"], "curated"), query, case["claims"], {})
                                     for case in manifest["cases"] if case["split"] == split for query in case["queries"]]
    if args.contrast:
        payload = args.contrast.read_bytes()
        contrast = json.loads(payload)
        assert contrast["manifestSha256"] == manifest_hash
        assert len({case["id"] for case in contrast["cases"]}) == len(contrast["cases"])
        groups["contrast"] = [((case["id"], "contrast"), case["query"], case["claims"], case["scope"])
                              for case in contrast["cases"]]
        fingerprints["contrast"] = sha256(payload).hexdigest()

    def trial(passages, search, verify):
        for turn, _, claims, scope in groups.get("contrast", ()):
            assert all(any(supports(claim, hit) and all(hit.get(key) == value for key, value in scope.items())
                           for hit in passages) for claim in claims), turn
        return {group: replay(rows, search, verify) for group, rows in groups.items()}

    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=trial)
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints=fingerprints)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: {arm: data["factsFound"] for arm, data in report[group]["arms"].items()} for group in groups}))


if __name__ == "__main__":
    main()
