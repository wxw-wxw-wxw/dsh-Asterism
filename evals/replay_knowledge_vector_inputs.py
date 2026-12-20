"""Compare passage headings and source names with body-only Knowledge embeddings."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

import numpy as np

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate, knowledge_encoder, passage_matrix
from knowledge_sentence_excerpt_trial import document_ids


PASSAGE_INPUTS = ("body", "section_and_body", "title_section_and_body")
TOP_K = 3


def source_title(hit):
    # Keep file/section words while splitting common document-name separators.
    return re.sub(r"[-_]+", " ", Path(hit["filename"]).stem)


def input_text(hit, arm):
    body = hit["text"]
    if arm == "body":
        return body
    section = hit["section"] or ""
    if arm == "section_and_body":
        return "\n".join(part for part in (section, body) if part)
    return "\n".join(part for part in (source_title(hit), section, body) if part)


def eval_inputs(groups, passages, verify, model):
    encoder = knowledge_encoder(model, threads=1)
    matrices = {}
    embedding_ms = {}
    for arm in PASSAGE_INPUTS:
        start = perf_counter()
        matrices[arm] = passage_matrix(encoder, (input_text(hit, arm) for hit in passages))
        embedding_ms[arm] = round((perf_counter() - start) * 1_000)
    scopes = {}
    query_embeddings = {}

    def candidates(scope, query):
        key = tuple(sorted(scope.items()))
        if key not in scopes:
            allowed = np.array([n for n, hit in enumerate(passages) if all(hit.get(name) == value
                                                                         for name, value in scope.items())], dtype=int)
            scopes[key] = allowed, {arm: matrix[allowed] for arm, matrix in matrices.items()}
        if query not in query_embeddings:
            query_embeddings[query] = np.asarray(encoder.space.unit_vector(encoder.embed_query(query)), dtype=np.float32)
        ids, scoped = scopes[key]
        embedding = query_embeddings[query]
        for arm, matrix in scoped.items():
            scores = matrix @ embedding
            top = np.argsort(-scores, kind="stable")[:TOP_K]
            yield arm, [(passages[ids[n]], float(scores[n])) for n in top]

    results = {}
    for group, rows in groups.items():
        claim_counts = {turn: len(claims) for turn, _, claims, _ in rows}
        totals = {arm: Counter() for arm in PASSAGE_INPUTS}
        coverage = {arm: defaultdict(set) for arm in PASSAGE_INPUTS}
        changed = []
        for turn, query, claims, scope in rows:
            output = {}
            for arm, ranked in candidates(scope, query):
                seen = set()
                for n, (hit, _) in enumerate(ranked):
                    assert all(hit.get(key) == value for key, value in scope.items())
                    verify(hit)
                    facts = {i for i, claim in enumerate(claims) if supports(claim, hit)}
                    seen.update(facts)
                    if n == 0 and facts:
                        totals[arm]["rank1"] += 1
                coverage[arm][turn].update(seen)
                totals[arm].update(negativePassages=0 if claims else len(ranked), passages=len(ranked))
                output[arm] = {"facts": sorted(seen), "results": [[hit["filename"], hit["start_line"], hit["end_line"],
                                                                  round(score, 6)] for hit, score in ranked]}
            if any(view["facts"] != output["body"]["facts"] for view in output.values()):
                changed.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope, "arms": output})
        results[group] = {"queries": len(rows), "factsExpected": sum(claim_counts.values()), "changes": changed, "arms": {
            arm: {**totals[arm], "factsFound": sum(map(len, coverage[arm].values())),
                  "factsAdded": sum(len(found - coverage["body"][turn]) for turn, found in coverage[arm].items()),
                  "factsLost": sum(len(found - coverage[arm][turn]) for turn, found in coverage["body"].items()),
                  "completeTurns": sum(count > 0 and count == len(coverage[arm][turn]) for turn, count in claim_counts.items())}
            for arm in PASSAGE_INPUTS}}
    return {"groups": results, "embeddingMs": embedding_ms, "uniqueQueryEmbeddings": len(query_embeddings)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--model", required=True, type=Path)
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    manifest = json.loads((args.snapshot / "manifest.json").read_bytes())
    for split in ("development", "holdout"):
        cases = [case for case in manifest["cases"] if case["split"] == split]
        groups["curated_" + split] = [((case["id"], "curated"), query, case["claims"], {})
                                     for case in cases for query in case["queries"]]
        groups["question_" + split] = [((case["id"], "question"), case["question"], case["claims"], {}) for case in cases]
    with (patch.dict(os.environ, {"HF_HUB_OFFLINE": "1"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, _, verify:
                          eval_inputs(groups, passages, verify, args.model))
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints=fingerprints, modelRevision=args.model.name,
                  snapshotMetadataSha256=sha256((args.model / "config.json").read_bytes()).hexdigest(), ranking="exact_cosine")
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: [report["groups"][group]["arms"][arm]["factsFound"] for arm in PASSAGE_INPUTS] for group in groups}))


if __name__ == "__main__":
    main()
