"""Measure keyword/vector agreement using isolated SQLite and Chroma Knowledge APIs."""

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


LIMIT = 3
RRF_CONSTANT = 60
ARMS = ("keyword", "vector", "vector_if_empty", "reciprocal_rank", "agreement_order", "partial_agreement_reserve")


def result_arms(keyword, vector):
    literal = keyword["matches"]
    semantic = vector["matches"]
    semantic_ranks = {hit["citation_id"]: n for n, hit in enumerate(semantic, 1)}
    literal_ranks = {hit["citation_id"]: n for n, hit in enumerate(literal, 1)}
    union = {hit["citation_id"]: hit for hit in [*literal, *semantic]}
    votes = Counter()
    for ranking in (literal_ranks, semantic_ranks):
        for citation, rank in ranking.items():
            votes[citation] += 1 / (RRF_CONSTANT + rank)
    fused = [union[citation] for citation, _ in votes.most_common(LIMIT)]
    # An exact keyword answer or a reserved Go declaration keeps the existing order.
    change_partial = (keyword["retrieval"]["mode"] == "multi_term_coverage"
                      and not keyword["retrieval"].get("heading_citation_id"))
    agreement = [hit for hit in literal if hit["citation_id"] in semantic_ranks]
    agreement_ids = {hit["citation_id"] for hit in agreement}
    ordered = agreement + [hit for hit in literal if hit["citation_id"] not in agreement_ids] if change_partial else literal
    reserve = ordered
    if change_partial and len(literal) >= 2 and any(hit["citation_id"] == literal[0]["citation_id"] for hit in semantic[:2]):
        supplemental = next((hit for hit in semantic[:2] if hit["citation_id"] not in literal_ranks), None)
        if supplemental:
            reserve = [*ordered[:LIMIT - 1], supplemental]
    return {"keyword": literal, "vector": semantic, "vector_if_empty": literal or semantic,
            "reciprocal_rank": fused, "agreement_order": ordered, "partial_agreement_reserve": reserve}


def measure(rows, search, verify):
    totals = {arm: Counter() for arm in ARMS}
    coverage = {arm: defaultdict(set) for arm in ARMS}
    claim_counts = {turn: len(claims) for turn, _, claims, _ in rows}
    queries = []
    latency = defaultdict(list)
    for turn, query, claims, scope in rows:
        inputs = {}
        for mode in ("keyword", "vector"):
            start = perf_counter()
            inputs[mode] = search(query, True, mode=mode, source=scope, language_hints=True)
            latency[mode].append((perf_counter() - start) * 1_000)
        baseline = inputs["keyword"]["matches"]
        original = {hit["citation_id"] for hit in baseline}
        trace = {}
        for arm, hits in result_arms(**inputs).items():
            assert len(hits) <= LIMIT
            assert len({hit["citation_id"] for hit in hits}) == len(hits)
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            found = [[n for n, claim in enumerate(claims) if supports(claim, hit)] for hit in hits]
            coverage[arm][turn].update(n for matches in found for n in matches)
            totals[arm].update(passages=len(hits), changed=int(hits != baseline),
                               rank1=int(bool(found and found[0])), negativeQueries=int(not claims and bool(hits)),
                               negativePassages=0 if claims else len(hits),
                               negativeNewPassages=0 if claims else sum(hit["citation_id"] not in original for hit in hits))
            trace[arm] = {"facts": found, "references": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
        queries.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope, "expectedFacts": len(claims),
                        "lexicalMode": inputs["keyword"]["retrieval"]["mode"], "arms": trace})
    arms = {}
    for arm, total in totals.items():
        found = coverage[arm]
        baseline = coverage["keyword"]
        arms[arm] = {**total, "factsFound": sum(map(len, found.values())),
                     "factsAdded": sum(len(facts - baseline[turn]) for turn, facts in found.items()),
                     "factsLost": sum(len(facts - found[turn]) for turn, facts in baseline.items()),
                     "completeEvidenceTurns": sum(count > 0 and len(found[turn]) == count for turn, count in claim_counts.items())}
    return {"queries": len(rows), "expectedFacts": sum(claim_counts.values()), "arms": arms, "rows": queries,
            "medianHttpMs": {mode: round(median(samples), 2) for mode, samples in latency.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--model", required=True, type=Path)
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    manifest = json.loads((args.snapshot / "manifest.json").read_bytes())
    for split in ("development", "holdout"):
        groups["curated_" + split] = [((case["id"], "curated"), query, case["claims"], {})
                                     for case in manifest["cases"] if case["split"] == split for query in case["queries"]]
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1",
             "HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, production_vector_snapshot=args.model,
                          keyword_trial=lambda _, search, verify: {name: measure(rows, search, verify)
                                                                    for name, rows in groups.items()})
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints=fingerprints,
                  modelRevision=args.model.name, vectorStore="chroma")
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: [report[group]["arms"][arm]["factsFound"] for arm in ARMS] for group in groups}))


if __name__ == "__main__":
    main()
