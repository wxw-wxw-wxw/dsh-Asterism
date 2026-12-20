"""Isolated EM-014 benchmark. Use a new output directory for each run."""

import argparse
from contextlib import closing
from importlib.metadata import version
import json
from pathlib import Path
import sqlite3
from time import perf_counter

import numpy as np


DIMENSIONS = 512
TOP_K = 10
QUERY_COUNT = 32
ELIGIBLE = ("main", "active", "sealed")
FILTER = {"$and": [{"project": "main"}, {"status": "active"}, {"phase": "sealed"}]}


def normalize(vectors):
    return vectors / np.linalg.norm(vectors, axis=1, keepdims=True)


def fixture(size):
    rng = np.random.default_rng(1402)
    centers = normalize(rng.standard_normal((64, DIMENSIONS), dtype=np.float32))
    vectors = normalize(centers[np.arange(size) % len(centers)]
                        + 0.045 * rng.standard_normal((size, DIMENSIONS), dtype=np.float32))
    scopes = [(("other", "active", "sealed") if i % 10 in (0, 1)
               else ("main", "released", "sealed") if i % 10 == 2
               else ("main", "active", "open") if i % 10 == 3
               else ELIGIBLE) for i in range(size)]
    # Use some excluded vectors as queries so the highest unfiltered hit would be ineligible.
    sample_ids = rng.choice(size, QUERY_COUNT, replace=False)
    sample_ids[:4] = [0, 1, 2, 3]
    return vectors, scopes, vectors[sample_ids]


def sqlite_store(db, vectors, scopes):
    db.executescript("""
        PRAGMA foreign_keys = ON;
        CREATE TABLE events (id INTEGER PRIMARY KEY, project TEXT, status TEXT, phase TEXT);
        CREATE INDEX event_scope ON events(project, status, phase);
        CREATE TABLE embeddings (id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, value BLOB NOT NULL);
    """)
    with db:
        db.executemany("INSERT INTO events VALUES (?, ?, ?, ?)", ((i, *scope) for i, scope in enumerate(scopes)))
        db.executemany("INSERT INTO embeddings VALUES (?, ?)",
                       ((i, vector.tobytes()) for i, vector in enumerate(vectors.astype("<f4", copy=False))))


def sqlite_candidates(db):
    rows = db.execute("""
        SELECT e.id, v.value FROM events AS e JOIN embeddings AS v ON v.id = e.id
        WHERE e.project = ? AND e.status = ? AND e.phase = ?
    """, ELIGIBLE).fetchall()
    matrix = np.frombuffer(b"".join(blob for _, blob in rows), dtype="<f4").reshape(-1, DIMENSIONS)
    return [event_id for event_id, _ in rows], matrix


def exact_query(candidates, query):
    ids, matrix = candidates
    scores = np.einsum("ij,j->i", matrix, query)
    top = np.argpartition(-scores, TOP_K - 1)[:TOP_K]
    return [ids[i] for i in top[np.argsort(-scores[top])]]


def sqlite_query(db, query):
    return exact_query(sqlite_candidates(db), query)


def chroma_client(path):
    import chromadb
    from chromadb.config import Settings

    return chromadb.PersistentClient(path=str(path), settings=Settings(anonymized_telemetry=False))


def chroma_store(path, vectors, scopes):
    client = chroma_client(path)
    collection = client.create_collection("engineering-events", embedding_function=None,
                                          configuration={"hnsw": {"space": "cosine", "ef_search": 100}})
    for start in range(0, len(vectors), 1000):
        end = min(start + 1000, len(vectors))
        collection.add(ids=[str(i) for i in range(start, end)], embeddings=vectors[start:end],
                       metadatas=[dict(zip(("project", "status", "phase"), scope, strict=True))
                                  for scope in scopes[start:end]])
    return collection


def chroma_query(collection, query):
    result = collection.query(query_embeddings=query.reshape(1, -1), n_results=TOP_K, where=FILTER, include=[])
    return [int(value) for value in result["ids"][0]]


def timed_queries(search, queries):
    for query in queries[:4]:
        search(query)
    times, results = [], []
    for query in queries:
        start = perf_counter()
        results.append(search(query))
        times.append((perf_counter() - start) * 1000)
    return results, {"p50_ms": float(np.median(times)), "p95_ms": float(np.percentile(times, 95))}


def compare_stores(root, size):
    directory = root / str(size)
    directory.mkdir()
    vectors, scopes, queries = fixture(size)
    sqlite_path, chroma_path = directory / "memory.sqlite", directory / "chroma"
    with closing(sqlite3.connect(sqlite_path)) as db:
        start = perf_counter()
        sqlite_store(db, vectors, scopes)
        sqlite_seconds = perf_counter() - start
        start = perf_counter()
        collection = chroma_store(chroma_path, vectors, scopes)
        chroma_seconds = perf_counter() - start
        expected, sqlite_times = timed_queries(lambda query: sqlite_query(db, query), queries)
        actual, chroma_times = timed_queries(lambda query: chroma_query(collection, query), queries)
        for rows in (expected, actual):
            assert all(len(hits) == TOP_K and all(scopes[i] == ELIGIBLE for i in hits) for hits in rows)
        recall = sum(len(set(a) & set(b)) for a, b in zip(expected, actual, strict=True)) / (len(queries) * TOP_K)
        sqlite_bytes = sqlite_path.stat().st_size
        chroma_bytes = sum(path.stat().st_size for path in chroma_path.rglob("*") if path.is_file())

        event_id = 4
        vector = vectors[event_id]
        assert sqlite_query(db, vector)[0] == chroma_query(collection, vector)[0] == event_id
        with db:
            db.execute("UPDATE events SET status = 'released' WHERE id = ?", (event_id,))
        assert event_id not in sqlite_query(db, vector)
        stale_chroma = event_id in chroma_query(collection, vector)
        assert stale_chroma
        collection.update(ids=[str(event_id)], metadatas=[{"status": "released"}])
        assert event_id not in chroma_query(collection, vector)
        with db:
            db.execute("DELETE FROM events WHERE id = ?", (event_id,))
        assert db.execute("SELECT 1 FROM embeddings WHERE id = ?", (event_id,)).fetchone() is None
        assert collection.get(ids=[str(event_id)], include=[])["ids"] == [str(event_id)]
        collection.delete(ids=[str(event_id)])
        assert collection.get(ids=[str(event_id)], include=[])["ids"] == []
    return {"vectors": size, "eligible": scopes.count(ELIGIBLE), "queries": len(queries), "top_k": TOP_K,
            "sqlite": {**sqlite_times, "bytes": sqlite_bytes, "insert_seconds": sqlite_seconds},
            "chroma": {**chroma_times, "bytes": chroma_bytes, "insert_seconds": chroma_seconds, "recall_at_10": recall},
            "scope_violations": 0, "chroma_stale_before_sync": stale_chroma, "cascade_and_explicit_delete_verified": True}


def verify_persisted(root):
    result = json.loads((root / "result.json").read_text(encoding="utf-8"))
    verification = []
    for row in result["stores"]:
        size = row["vectors"]
        directory = root / str(size)
        collection = chroma_client(directory / "chroma").get_collection("engineering-events", embedding_function=None)
        assert collection.count() == size - 1
        assert collection.get(ids=["4"], include=[])["ids"] == []
        vector = collection.get(ids=["5"], include=["embeddings"])["embeddings"][0]
        with closing(sqlite3.connect((directory / "memory.sqlite").resolve().as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("SELECT count(*) FROM embeddings").fetchone()[0] == size - 1
            assert db.execute("SELECT 1 FROM embeddings WHERE id = 4").fetchone() is None
            assert sqlite_query(db, vector)[0] == chroma_query(collection, vector)[0] == 5
            start = perf_counter()
            candidates = sqlite_candidates(db)
            cache_load_ms = (perf_counter() - start) * 1000
            assert exact_query(candidates, vector) == sqlite_query(db, vector)
        _, _, queries = fixture(size)
        _, times = timed_queries(lambda query: exact_query(candidates, query), queries)
        observation = {"vectors": size, "verified_reopen": True, "deleted_id_absent": True,
                       "sqlite_cache": {**times, "matrix_bytes": candidates[1].nbytes, "load_ms": cache_load_ms}}
        verification.append(observation)
        print(json.dumps(observation), flush=True)
    (root / "reopen.json").write_text(json.dumps(verification, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--sizes", type=int, nargs="+", default=[1000, 10000, 30000])
    parser.add_argument("--verify", action="store_true", help="Reopen a completed run in a fresh process")
    args = parser.parse_args()
    if args.verify:
        verify_persisted(args.output)
        return
    if any(size < 100 or size > 100_000 for size in args.sizes):
        parser.error("each size must be between 100 and 100000")
    args.output.mkdir(parents=True)
    result = {"versions": {"chroma": version("chromadb"), "numpy": np.__version__, "sqlite": sqlite3.sqlite_version},
              "dimensions": DIMENSIONS, "stores": []}
    for size in args.sizes:
        row = compare_stores(args.output, size)
        result["stores"].append(row)
        print(json.dumps(row), flush=True)
    (args.output / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
