"""Private evaluation routes served only by the isolated Knowledge runner."""

import os
from pathlib import Path
from time import perf_counter
from typing import Annotated
from uuid import UUID

from compare_knowledge_retrieval import current_passages, knowledge_encoder, passage_matrix, rank_passages
from fastapi import HTTPException, Query, Response

from app.api.engineering import ServiceDependency
from app.api.knowledge import SearchTerm, prompt_access
from app.config import DATABASE_URL
from app.main import app


evaluation_directory = Path(os.environ["ASTERISM_VECTOR_EVAL_DIRECTORY"]).resolve()
if DATABASE_URL != "sqlite:///" + (evaluation_directory / "evaluation.db").as_posix():
    raise RuntimeError("Live vector evaluation requires its isolated SQLite database.")


@app.post("/__knowledge_vector_eval/prepare")
def prepare(service: ServiceDependency):
    if getattr(app.state, "knowledge_vector_trial", None) is not None:
        raise HTTPException(409, "The evaluation index was already prepared.")
    started = perf_counter()
    passages = current_passages(service.repository.session)
    snapshot = Path(os.environ["ASTERISM_VECTOR_EVAL_SNAPSHOT"])
    if not passages:
        raise HTTPException(409, "Import evaluation documents first.")
    encoder = knowledge_encoder(snapshot)
    vectors = passage_matrix(encoder, (row["text"] for row in passages))
    app.state.knowledge_vector_trial = (encoder, passages, vectors)
    return {
        "model_key": encoder.space.model_key,
        "dimensions": encoder.space.dimensions,
        "current_passages": len(passages),
        "prepare_ms": round((perf_counter() - started) * 1000, 3),
    }


@app.get("/__knowledge_vector_eval/{session_id}/{request_id}")
def search(session_id: UUID, request_id: UUID, q: SearchTerm, service: ServiceDependency, response: Response,
           top_k: Annotated[int, Query(ge=1, le=2)] = 1):
    prompt_access(session_id, request_id, service, response)
    trial = getattr(app.state, "knowledge_vector_trial", None)
    if trial is None:
        raise HTTPException(503, "The evaluation index is unavailable.")
    started = perf_counter()
    hits = rank_passages(*trial, q, limit=top_k)
    result = {"candidate": hits[0] if hits else None} if top_k == 1 else {"candidates": hits}
    return {**result, "search_ms": round((perf_counter() - started) * 1000, 3)}
