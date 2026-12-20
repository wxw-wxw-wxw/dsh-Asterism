"""Compare Chroma's ranked Knowledge IDs with exact cosine over its stored vectors."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

import numpy as np

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.main import app
from app.repositories.knowledge_vector_index import chunk_key, vector_id


LIMIT = 3
EXPANDED = 12
HIGH_EF = 512
ARMS = ("chroma", "chroma_expanded", "chroma_high_ef", "exact_cosine")


def vector_fingerprint(records):
    digest = sha256()
    for name, vector in sorted(records, key=lambda item: item[0]):
        digest.update(name.encode("utf-8") + b"\0")
        digest.update(np.asarray(vector, dtype="<f4").tobytes())
    return digest.hexdigest()


def vector_key(hit):
    return vector_id((hit["document_id"], hit["version"], hit["chunk"]))


def audit(groups, passages, search, verify, compare_rebuilds, *, diagnose_initial=False, test_repair=False):
    status, service = app.state.knowledge_vectors
    assert status == "indexing" and service is not None
    index = service.index
    collection = index._collection(service.space)
    assert collection is not None
    initial_collection = collection
    initial = collection.configuration["hnsw"]
    assert initial["space"] == "cosine"
    stored = collection.get(include=["embeddings"])
    keys = tuple(stored["ids"])
    matrix = np.asarray(stored["embeddings"], dtype=np.float64)
    hits_by_id = {vector_key(hit): hit for hit in passages}
    assert set(keys) == hits_by_id.keys() and matrix.shape == (len(keys), service.space.dimensions)
    max_norm_error = float(np.max(np.abs(np.linalg.norm(matrix, axis=1) - 1)))
    scopes = {}
    embeddings = {}
    distance_errors = []
    traces = defaultdict(list)

    def chroma(query_vector, allowed_ids, requested):
        if not allowed_ids:
            return [], 0
        start = perf_counter()
        result = collection.query(query_embeddings=[query_vector.tolist()], ids=allowed_ids,
                                  n_results=min(requested, len(allowed_ids)), include=["distances"])
        elapsed = (perf_counter() - start) * 1000
        return list(zip(result["ids"][0], result["distances"][0], strict=True)), elapsed

    for name, rows in groups.items():
        for turn, query, claims, scope in rows:
            scope_key = tuple(sorted(scope.items()))
            if scope_key not in scopes:
                ids = sorted(key for key, hit in hits_by_id.items() if all(hit.get(k) == v for k, v in scope.items()))
                allowed = set(ids)
                positions = np.array([n for n, key in enumerate(keys) if key in allowed], dtype=int)
                scopes[scope_key] = ids, positions, matrix[positions]
            allowed_ids, positions, scoped_vectors = scopes[scope_key]
            raw_query = query.strip()
            if raw_query not in embeddings:
                embeddings[raw_query] = np.asarray(service.space.unit_vector(service.encoder.embed_query(raw_query)),
                                                  dtype=np.float64)
            vector = embeddings[raw_query]
            scores = scoped_vectors @ vector
            score_by_id = {keys[i]: float(score) for i, score in zip(positions, scores, strict=True)}
            order = np.argsort(-scores, kind="stable")[:LIMIT]
            exact = [keys[positions[n]] for n in order]
            current, current_ms = chroma(vector, allowed_ids, LIMIT)
            expanded, expanded_ms = chroma(vector, allowed_ids, EXPANDED)
            distance_errors.extend(abs(distance - (1 - score_by_id[key])) for key, distance in current + expanded)
            current_ids = [key for key, _ in current]
            actual = search(query, True, mode="vector", source=scope)
            assert [vector_key(hit) for hit in actual["matches"]] == current_ids, (name, turn, query)
            for hit in actual["matches"]:
                verify(hit)
            traces[name].append({"turn": turn, "query": query, "claims": claims, "scope": scope,
                                 "scope_key": scope_key, "embedding": vector, "scores": score_by_id,
                                 "ranks": {"chroma": current_ids,
                                           "chroma_expanded": sorted((key for key, _ in expanded), key=score_by_id.get,
                                                                     reverse=True)[:LIMIT], "exact_cosine": exact},
                                 "ms": {"chroma": current_ms, "chroma_expanded": expanded_ms}})

    diagnostics = []
    if diagnose_initial:
        vector_by_id = dict(zip(keys, matrix, strict=True))
        for rows in traces.values():
            for row in rows:
                missing = sorted(set(row["ranks"]["exact_cosine"]) - set(row["ranks"]["chroma"]))
                if not missing:
                    continue
                allowed_ids = scopes[row["scope_key"]][0]
                assert set(allowed_ids) == set(keys), "This probe must not bypass a product scope"
                vector = row["embedding"]
                full, _ = chroma(vector, allowed_ids, len(allowed_ids))
                ranked, _ = chroma(vector, list(reversed(allowed_ids)), LIMIT)
                unfiltered = collection.query(query_embeddings=[vector.tolist()], n_results=LIMIT, include=[])["ids"][0]
                repeat, _ = chroma(vector, allowed_ids, LIMIT)
                diagnosed = []
                for key in missing:
                    alone, _ = chroma(vector, [key], 1)
                    own, _ = chroma(vector_by_id[key], allowed_ids, 1)
                    diagnosed.append({"target": [hits_by_id[key]["filename"], hits_by_id[key]["start_line"]],
                                      "presentInExpanded": key in {item for item, _ in full},
                                      "presentInUnfilteredTop3": key in unfiltered,
                                      "presentWithReorderedIds": key in {item for item, _ in ranked},
                                      "presentWithOnlyTargetId": bool(alone and alone[0][0] == key),
                                      "selfQueryFirst": bool(own and own[0][0] == key),
                                      "presentOnRepeat": key in {item for item, _ in repeat}})
                diagnostics.append({"id": row["turn"], "expectedIds": len(allowed_ids),
                                    "allResultsCount": len(full), "missed": diagnosed})

    collection.modify(configuration={"hnsw": {"ef_search": HIGH_EF}})
    collection = index._collection(service.space)
    assert collection is not None and collection.configuration["hnsw"]["ef_search"] == HIGH_EF
    for rows in traces.values():
        for row in rows:
            allowed_ids = scopes[row["scope_key"]][0]
            high, elapsed = chroma(row["embedding"], allowed_ids, LIMIT)
            row["ranks"]["chroma_high_ef"] = [key for key, _ in high]
            row["ms"]["chroma_high_ef"] = elapsed

    arms = list(ARMS)
    if compare_rebuilds:
        # Reuse identical persisted vectors and the same sorted append batches as the current writer.
        sorted_positions = sorted(range(len(keys)), key=lambda n: chunk_key(keys[n]))
        for build in range(2):
            for search_ef in (initial["ef_search"], HIGH_EF):
                name = f"rebuild-{build + 1}-ef-{search_ef}"
                arms.append(name)
                collection = index.client.create_collection(name, configuration={"hnsw": {**initial, "ef_search": search_ef}},
                                                            embedding_function=None)
                for offset in range(0, len(keys), 12):
                    positions = sorted_positions[offset:offset + 12]
                    collection.upsert(ids=[keys[n] for n in positions], embeddings=matrix[positions].tolist(),
                                      metadatas=[{"document_id": hits_by_id[keys[n]]["document_id"],
                                                  "version": hits_by_id[keys[n]]["version"]} for n in positions])
                assert collection.count() == len(keys)
                for rows in traces.values():
                    for row in rows:
                        allowed_ids = scopes[row["scope_key"]][0]
                        ranked, elapsed = chroma(row["embedding"], allowed_ids, LIMIT)
                        row["ranks"][name] = [key for key, _ in ranked]
                        row["ms"][name] = elapsed

    summaries = {}
    for name, rows in traces.items():
        coverage = {arm: defaultdict(set) for arm in arms}
        totals = {arm: Counter() for arm in arms}
        differences = []
        for row in rows:
            details = {}
            ranks, claims, turn = row["ranks"], row["claims"], row["turn"]
            gold = set(ranks["exact_cosine"])
            exact_scores = row["scores"]
            for arm, ids in ranks.items():
                assert len(ids) <= LIMIT and len(ids) == len(set(ids))
                hits = [hits_by_id[key] for key in ids]
                for hit in hits:
                    verify(hit)
                    assert all(hit.get(k) == v for k, v in row["scope"].items())
                facts = {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
                coverage[arm][turn].update(facts)
                totals[arm].update(expectedPositions=len(gold), matchingPositions=len(set(ids) & gold),
                                   sameTop3=int(set(ids) == gold), sameOrder=int(ids == ranks["exact_cosine"]),
                                   extraNegatives=0 if claims else len(set(ids) - set(ranks["chroma"])))
                outranked = gold - set(ids)
                displaced = set(ids) - gold
                gap = (max(exact_scores[key] for key in outranked) - min(exact_scores[key] for key in displaced)
                       if outranked and displaced else 0)
                details[arm] = {"facts": sorted(facts), "hits": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits],
                                "scores": [round(exact_scores[key], 8) for key in ids], "maxMissedScoreGap": round(gap, 8)}
            if any(ids != ranks["exact_cosine"] for ids in ranks.values()):
                differences.append({"id": turn[0], "arm": turn[1], "query": row["query"], "scope": row["scope"], "ranks": details})
        summaries[name] = {"queries": len(rows), "arms": {
            arm: {**totals[arm], "factsFound": sum(map(len, coverage[arm].values())),
                  **({"medianIndexMs": round(median(row["ms"][arm] for row in rows), 3)} if arm != "exact_cosine" else {})}
            for arm in arms}, "differences": differences}
    repair = (probe_fixed_id_repair(initial_collection, initial, keys, matrix, traces, hits_by_id)
              if test_repair else None)
    return {"groups": summaries, "initialHnsw": initial, "highSearchEf": HIGH_EF, "maxStoredNormError": max_norm_error,
            "maxDistanceError": max(distance_errors, default=0), "uniqueQueryEmbeddings": len(embeddings),
            "passageVectorSha256": vector_fingerprint(zip(keys, matrix, strict=True)),
            "queryVectorSha256": vector_fingerprint(embeddings.items()), "initialCandidateDiagnostics": diagnostics,
            "fixedIdRepairTrial": repair}


def probe_fixed_id_repair(collection, config, keys, matrix, traces, hits_by_id):
    """Exercise writes only against the isolated collection created by this replay."""
    collection.modify(configuration={"hnsw": {"ef_search": config["ef_search"]}})
    allowed = sorted(keys)
    vectors = dict(zip(keys, matrix, strict=True))
    exemplar = next(iter(traces.values()))[0]["embedding"]

    def missing():
        indexed = collection.query(query_embeddings=[exemplar.tolist()], ids=allowed,
                                   n_results=len(allowed), include=[])["ids"][0]
        assert set(indexed) <= set(allowed)
        return sorted(set(allowed) - set(indexed))

    def snapshot():
        unavailable = missing()
        scores = Counter()
        for rows in traces.values():
            for row in rows:
                ranked = collection.query(query_embeddings=[row["embedding"].tolist()], ids=allowed,
                                          n_results=LIMIT, include=[])["ids"][0]
                found = {i for i, fact in enumerate(row["claims"]) if any(supports(fact, hits_by_id[key]) for key in ranked)}
                scores.update(requests=1, exact=sum(a == b for a, b in zip(ranked, row["ranks"]["exact_cosine"])),
                              facts=len(found), exactQueries=int(ranked == row["ranks"]["exact_cosine"]))
        return {"missingIds": unavailable, "scoring": dict(scores), "storedCount": collection.count()}

    def put(ids):
        collection.upsert(ids=ids, embeddings=[vectors[key].tolist() for key in ids],
                          metadatas=[{"document_id": hits_by_id[key]["document_id"],
                                      "version": hits_by_id[key]["version"]} for key in ids])

    prior = snapshot()
    stages = {"initial": prior}
    if prior["missingIds"]:
        try:
            put(prior["missingIds"])
        except Exception as error:
            stages["upsertError"] = type(error).__name__
        stages["afterUpsert"] = snapshot()
        unresolved = stages["afterUpsert"]["missingIds"]
        if unresolved:
            try:
                collection.delete(ids=unresolved)
                assert set(collection.get(ids=unresolved, include=[])["ids"]) == set()
                put(unresolved)
            except Exception as error:
                stages["deleteReinsertError"] = type(error).__name__
            stages["afterDeleteReinsert"] = snapshot()
    return stages


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--model", required=True, type=Path)
    parser.add_argument("--compare-rebuilds", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    manifest = json.loads((args.snapshot / "manifest.json").read_bytes())
    for split in ("development", "holdout"):
        groups["curated_" + split] = [((case["id"], "curated"), query, case["claims"], {})
                                     for case in manifest["cases"] if case["split"] == split for query in case["queries"]]
    with (patch.dict(os.environ, {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, production_vector_snapshot=args.model,
                          keyword_trial=lambda passages, search, verify:
                          audit(groups, passages, search, verify, args.compare_rebuilds))
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints=fingerprints, modelRevision=args.model.name)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: {arm: [data["factsFound"], data["sameTop3"]] for arm, data in result["arms"].items()}
                      for name, result in report["groups"].items()}))


if __name__ == "__main__":
    main()
