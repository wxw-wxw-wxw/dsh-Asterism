"""Compare MemoryHub candidate retrieval and a local cross-encoder on a frozen fixture."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from uuid import UUID

import numpy as np
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.database import Base, configure_sqlite_foreign_keys  # noqa: E402
from app.models.engineering import EngineeringEvent, Project  # noqa: E402
from app.models.event_stream import TurnReceipt  # noqa: E402
from app.models.event_vector_job import EventVectorJob, VECTOR_INPUT_FORMAT  # noqa: E402
from app.models.memory import utc_now  # noqa: E402
from app.models.turn_search import TurnSearch  # noqa: E402
from app.repositories.engineering import EngineeringRepository  # noqa: E402
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace, VectorInputIdentity  # noqa: E402
from app.schemas.engineering import EventSummary, render_event_vector_input  # noqa: E402
from app.schemas.retrieval import SearchQuery  # noqa: E402
from app.services.engineering import EngineeringService  # noqa: E402
from app.services.retrieval import RetrievalService  # noqa: E402
from app.services.vector_candidates import select_vector_candidates  # noqa: E402
from app.services.vector_store import bind_vector_store  # noqa: E402


FIXTURE = ROOT / "evals" / "cases" / "vector-reranker-zh.json"
EMBEDDING_MODEL = "BAAI/bge-small-zh-v1.5"
RERANKER_MODEL = "BAAI/bge-reranker-base"
POOL_SIZE = 8
RETURN_LIMIT = 3
RRF_CONSTANT = 60
PROJECT, FOREIGN_PROJECT = UUID(int=1), UUID(int=2)
PIPELINES = ("lexical", "dense", "hybrid", "hybrid_reranker")


class LocalReranker:
    """Evaluate the official ONNX sequence classifier without installing Torch."""

    def __init__(self, snapshot: Path, threads: int) -> None:
        from onnxruntime import InferenceSession, SessionOptions
        from tokenizers import Tokenizer

        self.tokenizer = Tokenizer.from_file(str(snapshot / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=512)
        self.tokenizer.enable_padding(pad_id=self.tokenizer.token_to_id("<pad>"), pad_token="<pad>")
        options = SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self.model = InferenceSession(str(snapshot / "onnx" / "model.onnx"), options,
                                      providers=["CPUExecutionProvider"])
        self.input_names = {item.name for item in self.model.get_inputs()}

    def score(self, query: str, passages: list[str]) -> list[float]:
        if not passages:
            return []
        encoded = self.tokenizer.encode_batch([(query, passage) for passage in passages])
        inputs = {
            "input_ids": [item.ids for item in encoded],
            "attention_mask": [item.attention_mask for item in encoded],
            "token_type_ids": [item.type_ids for item in encoded],
        }
        logits, = self.model.run(["logits"], {name: np.asarray(inputs[name], dtype=np.int64) for name in self.input_names})
        scores = logits.reshape(-1)
        if scores.size != len(passages) or not np.all(np.isfinite(scores)):
            raise RuntimeError("The reranker must return one finite logit per query-passage pair.")
        return scores.tolist()


def canonical_input(event):
    summary = EventSummary(goal=event["title"], facts=event["facts"], outcome="unverified").model_dump(mode="json")
    return summary, render_event_vector_input(event["title"], summary)


def seed(events, passages, vectors, sessions, index, space, directory):
    now = utc_now()
    labels, texts, eligible = {}, {}, set()
    with sessions() as session:
        bind_vector_store(session, index)
        session.add_all(Project(id=str(project), name=name, root_path=str(directory / name))
                        for project, name in ((PROJECT, "fixture"), (FOREIGN_PROJECT, "foreign")))
        session.flush()
        for number, (event, (summary, passage), vector) in enumerate(zip(events, passages, vectors, strict=True), 10):
            label, event_id = event["id"], UUID(int=number)
            scope = event.get("scope", "active")
            owner = FOREIGN_PROJECT if scope == "foreign" else PROJECT
            phase, status = ("open" if scope == "open" else "sealed"), ("released" if scope == "released" else "active")
            labels[str(event_id)] = label
            texts[label] = "\n".join([event["title"], *event["facts"]])
            if scope == "active":
                eligible.add(label)
            session.add(EngineeringEvent(id=str(event_id), project_id=str(owner), title=event["title"], event_type="debug",
                                         phase=phase, status=status, summary=summary if phase == "sealed" else None,
                                         sealed_at=now if phase == "sealed" else None, occurred_end_at=now))
            session.flush()
            session.add(TurnReceipt(project_id=str(owner), session_id=label, end_seq=1, start_seq=1,
                                    request_hash="0" * 64, event_id=str(event_id)))
            session.flush()
            session.add(TurnSearch(project_id=str(owner), event_id=str(event_id), session_id=label, start_seq=1, end_seq=1,
                                   keywords=event["keywords"], aliases=event["aliases"], search_text=texts[label],
                                   occurred_start_at=now, occurred_end_at=now))
            source = VectorInputIdentity(VECTOR_INPUT_FORMAT, sha256(passage.encode()).hexdigest())
            if phase == "sealed":
                session.add(EventVectorJob(project_id=str(owner), event_id=str(event_id), input_format=source.input_format,
                                           input_sha256=source.input_sha256, model_key=space.model_key,
                                           dimensions=space.dimensions, state="ready"))
            # The open control is deliberately present in Chroma to exercise the SQLite allowlist.
            index.upsert(owner, space, event_id, vector.tolist(), source=source)
        session.commit()
    return labels, texts, eligible


def reciprocal_rank(*rankings):
    scores = {}
    for ranking in rankings:
        for rank, (label, _) in enumerate(ranking, 1):
            scores[label] = scores.get(label, 0.0) + 1 / (RRF_CONSTANT + rank)
    return sorted(scores.items(), key=lambda row: (-row[1], row[0]))[:POOL_SIZE]


def run_query(query, sessions, index, space, embedder, reranker, labels, texts, eligible):
    start = perf_counter()
    with sessions() as session:
        service = RetrievalService(EngineeringService(EngineeringRepository(session)))
        result = service.search(str(PROJECT), SearchQuery(q=query, limit=POOL_SIZE))
        lexical = [(labels[hit.event_id], float(hit.score)) for hit in result.events]
    lexical_ms = (perf_counter() - start) * 1000

    start = perf_counter()
    vector, = embedder.query_embed([query])
    matches = select_vector_candidates(sessions, index, PROJECT, space, vector.tolist(), limit=POOL_SIZE)
    dense = [(labels[str(hit.event_id)], 1.0 - hit.distance) for hit in matches]
    dense_ms = (perf_counter() - start) * 1000

    start = perf_counter()
    hybrid = reciprocal_rank(lexical, dense)
    hybrid_ms = lexical_ms + dense_ms + (perf_counter() - start) * 1000
    start = perf_counter()
    scores = reranker.score(query, [texts[label] for label, _ in hybrid])
    reranked = sorted(((label, score) for (label, _), score in zip(hybrid, scores, strict=True)), key=lambda row: -row[1])
    rerank_ms = (perf_counter() - start) * 1000

    rankings = dict(zip(PIPELINES, (lexical, dense, hybrid, reranked), strict=True))
    if any(label not in eligible for ranking in rankings.values() for label, _ in ranking):
        raise RuntimeError("A result escaped the fixture's active, sealed project scope.")
    return rankings, dict(zip(PIPELINES, (lexical_ms, dense_ms, hybrid_ms, hybrid_ms + rerank_ms), strict=True))


def measure(rows):
    metrics = {}
    for pipeline in PIPELINES:
        negative_scores = [score for row in rows if row["split"] == "calibration" and row["expected"] is None
                           for _, score in row["rankings"][pipeline]]
        cutoff = max(negative_scores, default=None)
        holdout = [row for row in rows if row["split"] == "holdout"]
        for row in rows:
            raw = row["rankings"][pipeline]
            row.setdefault("accepted", {})[pipeline] = [label for label, score in raw
                                                       if cutoff is None or score > cutoff][:RETURN_LIMIT]
        positives = [row for row in holdout if row["expected"] is not None]
        negatives = [row for row in holdout if row["expected"] is None]
        metrics[pipeline] = {
            "cutoff_exclusive": cutoff,
            "positive_count": len(positives),
            "candidate_hits": sum(row["expected"] in [label for label, _ in row["rankings"][pipeline]] for row in positives),
            "raw_top_1_hits": sum(row["expected"] in [label for label, _ in row["rankings"][pipeline][:1]] for row in positives),
            "raw_top_3_hits": sum(row["expected"] in [label for label, _ in row["rankings"][pipeline][:3]] for row in positives),
            "accepted_top_3_hits": sum(row["expected"] in row["accepted"][pipeline] for row in positives),
            "negative_count": len(negatives),
            "negative_queries_returned": sum(bool(row["accepted"][pipeline]) for row in negatives),
            "irrelevant_results_returned": sum(label != row["expected"] for row in holdout for label in row["accepted"][pipeline]),
            "latency_p50_ms": float(np.percentile([row["latency_ms"][pipeline] for row in holdout], 50)),
            "latency_p95_ms": float(np.percentile([row["latency_ms"][pipeline] for row in holdout], 95)),
        }
    return metrics


def run(fixture, embedding_snapshot, reranker_snapshot, threads):
    from fastembed import TextEmbedding

    embedder = TextEmbedding(EMBEDDING_MODEL, specific_model_path=str(embedding_snapshot), local_files_only=True,
                             providers=["CPUExecutionProvider"], threads=threads)
    started = perf_counter()
    reranker = LocalReranker(reranker_snapshot, threads)
    reranker_load_ms = (perf_counter() - started) * 1000
    events, queries = fixture["events"], fixture["queries"]
    passages = [canonical_input(event) for event in events]
    vectors = list(embedder.passage_embed([passage for _, passage in passages]))
    space = EmbeddingSpace(f"fastembed:{EMBEDDING_MODEL}@{embedding_snapshot.name}:{VECTOR_INPUT_FORMAT}", len(vectors[0]))
    with TemporaryDirectory(prefix="memoryhub-rerank-", ignore_cleanup_errors=True) as temporary:
        directory = Path(temporary)
        engine = create_engine("sqlite://")
        configure_sqlite_foreign_keys(engine)
        Base.metadata.create_all(engine)
        sessions = sessionmaker(bind=engine, autoflush=False)
        try:
            index = ChromaEventIndex(directory / "chroma")
            labels, texts, eligible = seed(events, passages, vectors, sessions, index, space, directory)
            args = sessions, index, space, embedder, reranker, labels, texts, eligible
            run_query(queries[0]["q"], *args)
            rows = []
            for case in queries:
                rankings, latency = run_query(case["q"], *args)
                rows.append({**case, "rankings": rankings, "latency_ms": latency})
        finally:
            engine.dispose()
    return {
        "synthetic": True, "pool_size": POOL_SIZE, "return_limit": RETURN_LIMIT, "cpu_threads": threads,
        "embedding_model": EMBEDDING_MODEL, "embedding_revision": embedding_snapshot.name,
        "reranker_model": RERANKER_MODEL, "reranker_revision": reranker_snapshot.name,
        "reranker_load_ms": reranker_load_ms,
        "reranker_weight_bytes": (reranker_snapshot / "onnx" / "model.onnx").stat().st_size,
        "scope_leaks": 0, "holdout_metrics": measure(rows), "rows": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("embedding_snapshot", type=Path)
    parser.add_argument("reranker_snapshot", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=1)
    args = parser.parse_args()
    if args.threads < 1:
        parser.error("--threads must be positive")
    fixture = FIXTURE.read_bytes()
    report = run(json.loads(fixture), args.embedding_snapshot.resolve(strict=True), args.reranker_snapshot.resolve(strict=True),
                 args.threads)
    report["fixture_sha256"] = sha256(fixture).hexdigest()
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"fixture_sha256": report["fixture_sha256"], "holdout_metrics": report["holdout_metrics"]}, indent=2))


if __name__ == "__main__":
    main()
