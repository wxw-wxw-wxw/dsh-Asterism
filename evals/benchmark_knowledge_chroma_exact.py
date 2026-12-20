"""Measure exact top-three search over scoped vectors read out of a temporary Chroma store."""

import argparse
import json
import os
from pathlib import Path
from statistics import median, quantiles
from tempfile import TemporaryDirectory
from time import perf_counter

import numpy as np


SIZES = (53, 128, 256, 512, 1024)
DIMENSIONS = 512
ROUNDS = 24


def read_and_rank(collection, vector, allowed, dimensions=DIMENSIONS, limit=3):
    payload = collection.get(ids=allowed, include=["embeddings"])
    result_ids = payload["ids"]
    vectors = np.asarray(payload["embeddings"], dtype=np.float64)
    if len(result_ids) != len(allowed) or set(result_ids) != set(allowed) or vectors.shape != (len(allowed), dimensions):
        raise ValueError("Could not read one embedding for each eligible ID")
    scores = vectors @ vector
    order = sorted(range(len(result_ids)), key=lambda i: (-scores[i], result_ids[i]))[:limit]
    return [result_ids[i] for i in order]


def benchmark(client, size, rng, dimensions):
    collection = client.create_collection(f"chroma-exact-bench-{size}", configuration={"hnsw": {"space": "cosine"}},
                                          embedding_function=None)
    ids = [f"allowed-{i:04d}" for i in range(size)]
    excluded = [f"outside-scope-{i:02d}" for i in range(8)]
    matrix = rng.normal(size=(size, dimensions))
    matrix = (matrix / np.linalg.norm(matrix, axis=1, keepdims=True)).astype(np.float32)
    # Put a perfect match outside the allowed scope for every query.
    queries = matrix[:len(excluded)].astype(np.float64)
    all_vectors = [*matrix.tolist(), *queries.tolist()]
    all_ids = [*ids, *excluded]
    for offset in range(0, len(all_ids), 12):
        collection.upsert(ids=all_ids[offset:offset + 12], embeddings=all_vectors[offset:offset + 12])
    assert collection.count() == len(all_ids)
    reference = []
    for vector in queries:
        scores = matrix.astype(np.float64) @ vector
        reference.append([ids[i] for i in np.argsort(-scores, kind="stable")[:3]])
    samples = {"chroma": [], "read_exact": []}
    exact_order = {"chroma": 0, "read_exact": 0}
    allowed = set(ids)
    for run in range(ROUNDS + 2):
        row = run % len(queries)
        vector = queries[row]
        arms = ("chroma", "read_exact") if run % 2 == 0 else ("read_exact", "chroma")
        for arm in arms:
            start = perf_counter()
            if arm == "chroma":
                got = collection.query(query_embeddings=[vector.tolist()], ids=ids, n_results=3, include=[])["ids"][0]
            else:
                got = read_and_rank(collection, vector, ids, dimensions)
            elapsed = (perf_counter() - start) * 1000
            assert set(got) <= allowed and len(got) == 3
            if run >= 2:
                samples[arm].append(elapsed)
                exact_order[arm] += got == reference[row]
    assert exact_order["read_exact"] == ROUNDS
    return {arm: {"medianMs": round(median(values), 3), "p95Ms": round(quantiles(values, n=20, method="inclusive")[18], 3),
                  "rankedSameAsReference": exact_order[arm], "queries": len(values)}
            for arm, values in samples.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--dimensions", type=int, choices=(512, 1024), default=DIMENSIONS)
    args = parser.parse_args()
    os.environ["ANONYMIZED_TELEMETRY"] = "FALSE"
    from chromadb import __version__, PersistentClient

    rng = np.random.default_rng(194)
    with TemporaryDirectory() as temp:
        client = PersistentClient(path=temp)
        try:
            measurements = {size: benchmark(client, size, rng, args.dimensions) for size in SIZES}
        finally:
            close = getattr(client, "close", None)
            if close:
                close()
            else:
                client._system.stop()
    report = {"chromaVersion": __version__, "dimensions": args.dimensions, "outOfScopeControlsPerSize": 8,
              "measurements": measurements, "externalCalls": 0}
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps(measurements))


if __name__ == "__main__":
    main()
