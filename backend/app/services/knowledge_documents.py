"""Rank current document versions, then open only evidence in a selected version."""
from collections import Counter
from math import log
import re

from fastapi import HTTPException
from sqlalchemy import and_, func, select

from app.models.knowledge import KnowledgeChunk as Chunk, KnowledgeDocument as Document, KnowledgeVersion as Version
from app.schemas.retrieval import normalized
from app.services.knowledge_keyword_search import source_view
from app.services.knowledge_source_scope import KnowledgeKeywordScope, source_fields
from app.services.knowledge_vector_cleanup import current_chunks
from app.services.vector_store import require_vector_store


def terms(text):
    words = re.findall(r"[a-z0-9_]+", text.casefold())
    for part in re.findall(r"[\u3400-\u9fff]+", text):
        words.extend(part[i:i+2] for i in range(len(part)-1))
    return set(words)


def lexical_order(overlap):
    """Score distinct shared words over the eligible chunks, with stable source-order ties."""
    df = Counter(word for words in overlap.values() for word in words)
    scores = {key: sum(log((len(overlap)+1)/df[word]) for word in sorted(words))
              for key, words in overlap.items() if words}
    return sorted(scores, key=scores.get, reverse=True)


def eligible(statement, source, required):
    query = current_chunks(statement).join(Version, and_(
        Version.document_id == Chunk.document_id, Version.version == Chunk.version))
    if required:
        if any(not normalized(term).split() or len(term.strip()) > 96 for term in required):
            raise HTTPException(422, "Invalid required literal.")
        return query.where(*KnowledgeKeywordScope(source, tuple(required)).conditions())
    return query.where(*source.conditions()) if source else query


def rank_documents(session, verify, query, source, required, vectors):
    """Never hold SQLite open during embedding. Rebuild the eligible set before emitting metadata."""
    vector_keys = []
    status = "disabled"
    if vectors is not None:
        try:
            require_vector_store(session, vectors.store)
            allowed = {tuple(row) for row in session.execute(eligible(
                select(Chunk.document_id, Chunk.version, Chunk.number), source, required))}
            session.rollback()
            if not allowed:
                status = "empty"
            elif allowed - vectors.index.indexed(vectors.space):
                status = "indexing"
            else:
                vector_keys = vectors.index.query(vectors.space, vectors.encoder.embed_query(query), allowed, 2048)
                status = "ready"
        except Exception:
            # A failed derived index must not prevent lexical navigation or relax scope.
            status = "unavailable"
        finally:
            session.rollback()
    session.connection().exec_driver_sql("BEGIN")
    try:
        if verify is not None:
            verify()
        info = {"vector_status": status, "documents": []}
        if source:
            info["source_scope"] = {**source.fields(), "status": "present" if source.present(session) else "missing"}
        vocabulary = terms(query)
        overlap, meta = {}, {}
        rows = eligible(select(Version, Chunk.number, Chunk.text, Chunk.section), source, required)
        for version, number, text, section in session.execute(rows.order_by(Version.filename, Version.document_id,
                                                                           Chunk.number).execution_options(yield_per=128)):
            key = (version.document_id, version.version, number)
            words = vocabulary & terms(text + " " + (section or ""))
            overlap[key] = words
            meta[key[:2]] = version

        fused = Counter()
        for order in (lexical_order(overlap), [k for k in vector_keys if k in overlap]):
            for rank, key in enumerate(order, 1):
                fused[key] += 1 / (20 + rank)
        documents = {}
        for key in sorted(fused, key=fused.get, reverse=True):
            if key[:2] not in documents and len(documents) >= 5:
                continue
            best = documents.setdefault(key[:2], [])
            if len(best) < 2:
                best.append(key[2])
        for key, best in documents.items():
            version = meta[key]
            info["documents"].append({"document_id": key[0], "version": key[1], "filename": version.filename,
                                      "chunks": version.chunk_count, "best": best, **source_fields(version)})
        return info
    finally:
        session.rollback()


def passages(session, document, version, source, required, start, literal, best, locate=None):
    """Keep PDF page and chunk coordinates, including multiple chunks on one long line."""
    current = session.get(Document, document)
    if not current or current.current_version != version:
        return {"status": "source_version_changed", "matches": []}
    rows = eligible(select(Document, Version, Chunk), source, required).where(
        Chunk.document_id == document, Chunk.version == version, Chunk.number >= start)
    if locate is not None:
        if literal is not None or best is not None or start != 1:
            raise HTTPException(422, "A new location query cannot be combined with a cursor or existing positions.")
        # Re-rank only the selected revision's eligible text. Do not expose zero-score chunks.
        words = terms(locate)
        bodies = rows.with_only_columns(Chunk.number, Chunk.text, maintain_column_froms=True)
        overlap = {number: words & terms(text) for number, text in session.execute(
            bodies.order_by(Chunk.number).execution_options(yield_per=128))}
        best = lexical_order(overlap)[:2]
        if not best:
            return {"status": "ok", "matches": [], "next_chunk": None}
    if literal:
        rows = rows.where(func.instr(Chunk.search_text, normalized(literal)) > 0)
    if best:
        rows = rows.where(Chunk.number.in_(best))
    found = [source_view(*row) for row in session.execute(rows.order_by(Chunk.number).limit(4))]
    if best:
        found.sort(key=lambda hit: best.index(hit["chunk"]))
    return {"status": "ok", "matches": found[:3], "next_chunk": found[3]["chunk"] if len(found) > 3 else None}
