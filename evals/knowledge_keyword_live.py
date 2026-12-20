"""Private runtime keyword coverage route for the isolated DSH evaluation."""

import json
import os
from pathlib import Path
from time import perf_counter
from uuid import UUID

from benchmark_knowledge_keyword_coverage import SIZES, background_documents
from compare_knowledge_keyword_coverage import LIMIT, keyword_coverage
from compare_knowledge_retrieval import FIXTURE, current_passages
from fastapi import HTTPException, Response
from knowledge_keyword_sqlite import sqlite_keyword_coverage
from sqlalchemy import and_, func, select

from app.api.engineering import ServiceDependency
from app.api.knowledge import SearchTerm, document_language_hints, prompt_access, retrieve_documents, upload_document
from app.config import DATABASE_URL
from app.main import app
from app.models.knowledge import KnowledgeChunk, KnowledgeDocument
from app.services.knowledge_keyword_search import sqlite_combined_keyword_search


directory = Path(os.environ["ASTERISM_KEYWORD_EVAL_DIRECTORY"]).resolve()
if DATABASE_URL != "sqlite:///" + (directory / "evaluation.db").as_posix():
    raise RuntimeError("Live keyword coverage requires its isolated SQLite database.")

use_sqlite = os.environ.get("ASTERISM_KEYWORD_EVAL_SQLITE") == "1"
use_combined = os.environ.get("ASTERISM_KEYWORD_EVAL_COMBINED") == "1"


def verify_combined_search(service):
    """Compare full result order, fallback mode and invalid inputs before adding background."""
    fixture = json.loads(FIXTURE.read_bytes())
    queries = list(dict.fromkeys([row[key] for row in fixture["cases"] for key in ("query", "terms")] + [
        "凭据校验 暂停队列", "warm-standby failover", "obsolete-tulip-614 retired", "退款 退款 到账",
        "离职 生产账号 吊销 期限", "同步作业 失败 重试 等待时间", "附件 上传 上限 大小",
        "missing-term 管理员", "不存在", "missing-term 退款", " ".join(f"word{i}" for i in range(13)),
    ]))
    session = service.repository.session
    session.connection().exec_driver_sql("BEGIN")
    try:
        modes = {}
        for query in queries:
            try:
                expected = retrieve_documents(query, service, limit=LIMIT, fallback=True)
            except HTTPException as original:
                try:
                    sqlite_combined_keyword_search(session, query, optimize=False)
                except HTTPException as combined:
                    if (original.status_code, original.detail) != (combined.status_code, combined.detail):
                        raise ValueError(f"Validation mismatch for {query}") from combined
                    modes["rejected"] = modes.get("rejected", 0) + 1
                    continue
                raise ValueError(f"Combined search accepted invalid query: {query}") from original
            if expected["retrieval"]["mode"] in ("empty", "single_term"):
                ranked = sqlite_keyword_coverage(session, query)
                if ranked:
                    expected = {"matches": ranked, "retrieval": {"mode": "multi_term_coverage"}}
            actual = sqlite_combined_keyword_search(session, query, optimize=False)
            if actual != expected:
                raise ValueError(f"Combined search differs for {query}")
            mode = actual["retrieval"]["mode"]
            modes[mode] = modes.get(mode, 0) + 1
        return {"queries": len(queries), "modes": modes}
    finally:
        session.rollback()


@app.post("/__knowledge_keyword_eval/prepare-scale")
def prepare_scale(service: ServiceDependency):
    if not use_sqlite:
        raise HTTPException(404)
    session = service.repository.session
    chunks, documents = KnowledgeChunk, KnowledgeDocument
    query = select(func.count()).select_from(chunks).join(documents, and_(
        documents.id == chunks.document_id, documents.current_version == chunks.version))
    if session.scalar(query) != SIZES[0]:
        raise HTTPException(409, "Expected the original benchmark corpus.")
    session.rollback()
    parity = verify_combined_search(service) if use_combined else None
    for start, stop in zip(SIZES, SIZES[1:]):
        for filename, text, expected in background_documents(start - SIZES[0], stop - SIZES[0]):
            document = upload_document(service, Response(), text.encode(), filename)
            if document["chunk_count"] != expected:
                raise ValueError("Scale document changed the expected chunk count.")
    return {"current_passages": session.scalar(query), "documents": session.scalar(select(func.count()).select_from(documents)),
            "parity": parity}


@app.get("/__knowledge_keyword_eval/{session_id}/{request_id}")
def search(session_id: UUID, request_id: UUID, q: SearchTerm, service: ServiceDependency, response: Response,
           language_hints: bool = False):
    session = service.repository.session
    session.connection().exec_driver_sql("BEGIN")
    try:
        prompt_access(session_id, request_id, service, response)
        if use_combined:
            started = perf_counter()
            result = sqlite_combined_keyword_search(session, q, optimize=False)
            elapsed_ms = round((perf_counter() - started) * 1000, 3)
            hints = {"language_hints": document_language_hints(service)} if language_hints else {}
            coverage = None
            if result["retrieval"]["mode"] == "multi_term_coverage":
                coverage = {"hits": [
                    {"citation_id": hit["citation_id"], "literal_terms": direct, "soft_terms": soft}
                    for hit, direct, soft in keyword_coverage(q, result["matches"])
                ]}
            return {**result, **hints, "combined_ms": elapsed_ms, "coverage": coverage}
        start_lexical = perf_counter()
        result = retrieve_documents(q, service, limit=LIMIT, fallback=True)
        lexical = {"mode": result["retrieval"]["mode"], "matches": len(result["matches"])}
        if use_sqlite:
            lexical["search_ms"] = round((perf_counter() - start_lexical) * 1000, 3)
        hints = {"language_hints": document_language_hints(service)} if language_hints else {}
        if lexical["mode"] not in ("empty", "single_term"):
            return {**result, **hints, "lexical": lexical, "coverage": None}
        start = perf_counter()
        if use_sqlite:
            hits = sqlite_keyword_coverage(session, q)
            ranked = keyword_coverage(q, hits)
        else:
            ranked = keyword_coverage(q, current_passages(session))
        coverage = {"search_ms": round((perf_counter() - start) * 1000, 3), "hits": [
            {"citation_id": hit["citation_id"], "literal_terms": direct, "soft_terms": soft} for hit, direct, soft in ranked
        ]}
        if ranked:
            result = {"matches": [hit for hit, _, _ in ranked], "retrieval": {"mode": "multi_term_coverage"}}
        return {**result, **hints, "lexical": lexical, "coverage": coverage}
    finally:
        session.rollback()
