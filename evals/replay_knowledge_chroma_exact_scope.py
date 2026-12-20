"""Validate the proposed read-only exact search behind the real Knowledge API in isolation."""

import argparse
from collections import Counter
from contextlib import nullcontext
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch
from uuid import UUID

import numpy as np
from fastapi.testclient import TestClient

from benchmark_knowledge_chroma_exact import read_and_rank
from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import app, evaluate, upload
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_personal_notes import load_documents
from app.repositories.knowledge_vector_index import ChromaKnowledgeIndex, chunk_key, vector_id


PG17 = {"source_product": "postgresql", "source_release": "17"}
PG16 = {**PG17, "source_release": "16"}
QUERY = "The future switch stays open for nine seconds."
FOREIGN = str(UUID("75486134-4248-4bce-a28b-9e40911e2846")), 1, 1


def trial(passages, search, verify):
    service = app.state.knowledge_vectors[1]
    production = ChromaKnowledgeIndex.query
    index = service.index
    collection = index._collection(service.space)
    assert collection is not None
    current = next(hit for hit in passages if hit["filename"] == "current-guide.txt")
    active = current["document_id"], current["version"], current["chunk"]
    old = current["document_id"], 1, 1
    assert active[1] == 2
    injected = service.encoder.embed_query(QUERY)
    index.upsert(service.space, [(old, injected), (FOREIGN, injected)])
    all_ids = set(collection.get(include=[])["ids"])
    assert vector_id(old) in all_ids and vector_id(FOREIGN) in all_ids

    visited = []
    change_during_search = False
    rewritten = []
    client = TestClient(app)

    def exact(self, space, embedding, allowed, limit):
        assert self is index and len(allowed) <= 128
        keys = sorted(vector_id(key) for key in allowed)
        visited.append(keys)
        assert vector_id(old) not in keys and vector_id(FOREIGN) not in keys
        vector = np.asarray(space.unit_vector(embedding), dtype=np.float64)
        ids = [chunk_key(value) for value in read_and_rank(collection, vector, keys, space.dimensions, limit)]
        if change_during_search:
            assert active in ids
            document = upload(client, "current-guide.txt", "The replacement changes this specific switch.", document_id=active[0],
                              expected_version=2, **PG17)
            rewritten.append(document["current_version"])
        return ids

    witnesses = {}
    try:
        prior = search(QUERY, True, mode="vector", source=PG17)
        assert prior["matches"] == [current]
        with patch.object(type(collection), "query", return_value={"ids": [[]]}):
            absent = search(QUERY, True, mode="vector", source=PG17)
            assert absent["matches"] == [] and absent["source_scope"]["status"] == "present"
            with patch.object(ChromaKnowledgeIndex, "query", exact):
                restored = search(QUERY, True, mode="vector", source=PG17)
                assert restored == prior
                verify(restored["matches"][0])
                assert visited[-1] == [vector_id(active)]
                other = search(QUERY, True, mode="vector", source=PG16)
                assert [hit["filename"] for hit in other["matches"]] == ["older-edition.txt"]
                verify(other["matches"][0])
                assert visited[-1] != [vector_id(active)]
                count = len(visited)
                absent_edition = search(QUERY, True, mode="vector", source={**PG17, "source_release": "18"})
                assert len(visited) == count and absent_edition["source_scope"]["status"] == "missing"
                assert absent_edition["matches"] == []
                unscoped = search(QUERY, True, mode="vector")
                for hit in unscoped["matches"]:
                    verify(hit)
                assert len(visited[-1]) == len(passages) and len(unscoped["matches"]) == len(passages)
                change_during_search = True
                racing = search(QUERY, True, mode="vector", source=PG17)
                assert rewritten == [3] and racing["matches"] == []
        assert ChromaKnowledgeIndex.query is production
        witnesses.update(syntheticIndexMissRestored=True, priorCitation=restored["matches"][0]["citation_id"],
                         explicitEditionsKeptSeparate=True, missingEditionStayedEmpty=True, orphanVectorsExcluded=2,
                         replacedMidSearchReturned=0, revisedDocumentVersion=rewritten[0], visited=visited)
    finally:
        client.close()
    return witnesses


def compare_notes(passages, cases, search, verify):
    service = app.state.knowledge_vectors[1]
    index = service.index
    collection = index._collection(service.space)
    assert collection is not None and len(passages) <= 128

    def exact(self, space, embedding, allowed, limit):
        assert self is index and len(allowed) == len(passages)
        vector = np.asarray(space.unit_vector(embedding), dtype=np.float64)
        eligible = sorted(vector_id(key) for key in allowed)
        return [chunk_key(value) for value in read_and_rank(collection, vector, eligible, space.dimensions, limit)]

    totals = {form: {arm: Counter() for arm in ("chroma", "exact")} for form in ("natural", "focused")}
    timings = {"chroma": [], "exact": []}
    changed = []
    for number, case in enumerate(cases):
        assert all(any(supports(claim, hit) for hit in passages) for claim in case["claims"]), case["id"]
        for form in totals:
            query = case[form]
            results = {}
            mode_order = ("chroma", "exact") if number % 2 == 0 else ("exact", "chroma")
            for arm in mode_order:
                scope = patch.object(ChromaKnowledgeIndex, "query", exact) if arm == "exact" else nullcontext()
                with scope:
                    start = perf_counter()
                    results[arm] = search(query, True, mode="vector")["matches"]
                    timings[arm].append((perf_counter() - start) * 1000)
            row = {"id": case["id"], "form": form, "original": [], "exact": []}
            for arm, hits in results.items():
                for hit in hits:
                    verify(hit)
                facts = sorted({i for i, claim in enumerate(case["claims"]) if any(supports(claim, hit) for hit in hits)})
                totals[form][arm].update(queries=1, expected=len(case["claims"]), covered=len(facts),
                                         negativePassages=0 if case["claims"] else len(hits))
                row["original" if arm == "chroma" else "exact"] = {"facts": facts, "citations": [hit["citation_id"] for hit in hits]}
            if row["original"] != row["exact"]:
                changed.append(row)
    return {"totals": totals, "changes": changed,
            "medianHttpMs": {arm: round(median(values), 3) for arm, values in timings.items()}}


def panel_checks(passages, _search, verify):
    service = app.state.knowledge_vectors[1]
    index = service.index
    collection = index._collection(service.space)
    assert collection is not None and 8 <= len(passages) <= 128

    def exact(self, space, embedding, allowed, limit):
        assert self is index and limit == 8
        vector = np.asarray(space.unit_vector(embedding), dtype=np.float64)
        eligible = sorted(vector_id(key) for key in allowed)
        return [chunk_key(value) for value in read_and_rank(collection, vector, eligible, space.dimensions, limit)]

    original_get = type(collection).get

    def truncated_get(self, *args, **kwargs):
        payload = original_get(self, *args, **kwargs)
        if kwargs.get("include") == ["embeddings"]:
            payload = {**payload, "ids": payload["ids"][1:], "embeddings": payload["embeddings"][1:]}
        return payload

    client = TestClient(app)
    try:
        params = {"q": "恢复已关闭的查询权限", "mode": "vector"}
        with patch.object(ChromaKnowledgeIndex, "query", exact):
            before = client.get("/knowledge/search", params=params)
            before.raise_for_status()
            result = before.json()
            assert len(result["matches"]) == 8
            for hit in result["matches"]:
                verify(hit)
            with patch.object(type(collection), "get", truncated_get):
                incomplete = client.get("/knowledge/search", params=params)
            assert incomplete.status_code == 503 and incomplete.json() == {"detail": "knowledge-vector-unavailable"}
            assert client.get("/knowledge/search", params=params).json() == result
    finally:
        client.close()
    return {"panelReturnedAllEightCandidates": True, "incompleteReadStatus": 503,
            "sourceCitations": [hit["citation_id"] for hit in result["matches"]]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--real-notes", type=Path)
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--panel", action="store_true")
    args = parser.parse_args()
    documents = {"current-guide.txt": QUERY, "older-edition.txt": "In the older edition it remains open for eight seconds.",
                 "personal-notes.txt": "A general concept note describes switches with no release label."}
    fixture = {"documents": documents, "old_versions": {"current-guide.txt": "The expired revision says thirty seconds."},
               "source_labels": {"current-guide.txt": PG17, "older-edition.txt": PG16}, "cases": []}
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    if args.real_notes:
        raw = args.real_notes.read_bytes()
        manifest = json.loads(raw)
        documents, digests = load_documents(manifest)
        fixture = {"documents": documents, "old_versions": {}, "cases": []}
        with patch.dict(os.environ, flags), TemporaryDirectory() as tmp:
            trials = []
            for number in range(args.repeats):
                directory = Path(tmp) / str(number)
                directory.mkdir()
                with patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)):
                    def evaluate_notes(passages, search, verify):
                        return (panel_checks(passages, search, verify) if args.panel else
                                compare_notes(passages, manifest["cases"], search, verify))

                    trials.append(evaluate(fixture, directory, None, production_vector_snapshot=args.model,
                                           keyword_trial=evaluate_notes))
        report = {"trials": trials, "fixtureSha256": sha256(raw).hexdigest(), "repoDocumentSha256": digests}
    else:
        with (patch.dict(os.environ, flags), TemporaryDirectory() as tmp,
              patch("app.api.knowledge.uuid4", side_effect=document_ids(documents))):
            report = evaluate(fixture, Path(tmp), None, production_vector_snapshot=args.model, keyword_trial=trial)
    report.update(modelRevision=args.model.name, externalCalls=0, productionCodeChanged=False)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps([{"totals": row["totals"], "changed": len(row["changes"]), "medianHttpMs": row["medianHttpMs"]}
                      for row in report["trials"]] if args.real_notes and not args.panel else report))


if __name__ == "__main__":
    main()
