from collections.abc import Callable, Sequence
from logging import getLogger
from threading import Event
from typing import Protocol
from uuid import UUID

from sqlalchemy import and_, select, tuple_
from sqlalchemy.orm import Session

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services.knowledge_keyword_search import source_view
from app.services.knowledge_source_scope import KnowledgeSourceScope
from app.services.knowledge_vector_cleanup import current_chunks, current_keys
from app.services.vector_embedding import FastEmbedEncoder
from app.services.vector_store import require_vector_store


logger = getLogger(__name__)


class KnowledgeEncoder(Protocol):
    space: EmbeddingSpace

    def embed_passage(self, text: str) -> Sequence[float]: ...

    def embed_query(self, text: str) -> Sequence[float]: ...


class KnowledgeIndexPending(Exception):
    pass


class KnowledgeVectorSearch:
    """Use only current SQLite chunks as eligible Chroma candidates and citation sources."""

    def __init__(self, encoder: KnowledgeEncoder, store: ChromaEventIndex, scope: UUID):
        self.encoder = encoder
        self.space = encoder.space
        self.store = store
        self.index = store.knowledge_chunks(scope)

    def status(self, session: Session) -> dict:
        require_vector_store(session, self.store)
        current = current_keys(session)
        ready = len(current & self.index.indexed(self.space))
        return {"status": "ready" if ready == len(current) else "indexing", "indexed_chunks": ready,
                "current_chunks": len(current)}

    def fill(self, sessions: Callable[[], Session], stop: Event, limit: int = 12) -> int:
        with sessions() as session:
            require_vector_store(session, self.store)
            missing = sorted(current_keys(session) - self.index.indexed(self.space))[:limit]
            if not missing:
                return 0
            rows = session.execute(current_chunks(select(KnowledgeChunk)).where(tuple_(KnowledgeChunk.document_id,
                KnowledgeChunk.version, KnowledgeChunk.number).in_(missing))).scalars().all()
        vectors = []
        for chunk in rows:
            if stop.is_set():
                return 0
            vectors.append(((chunk.document_id, chunk.version, chunk.number), self.encoder.embed_passage(chunk.text)))
        if vectors and not stop.is_set():
            with sessions() as session, EngineeringRepository(session).write():
                require_vector_store(session, self.store)
                current = current_keys(session)
                self.index.upsert(self.space, [(key, values) for key, values in vectors if key in current])
        return len(rows)

    def search(self, session: Session, term: str, limit: int, verify: Callable[[], None] | None = None,
               source: KnowledgeSourceScope | None = None) -> dict:
        require_vector_store(session, self.store)
        # Release SQLite during model inference and Chroma ranking. Recheck permission and versions before returning bodies.
        session.rollback()
        session.connection().exec_driver_sql("BEGIN")
        try:
            if verify is not None:
                verify()
            require_vector_store(session, self.store)
            if source and not source.present(session):
                return {"matches": [], "retrieval": {"mode": "empty"}, "source_scope": {**source.fields(), "status": "missing"}}
            current = current_keys(session, source)
        finally:
            session.rollback()
        if current - self.index.indexed(self.space):
            raise KnowledgeIndexPending
        ranked = self.index.query(self.space, self.encoder.embed_query(term), current, limit) if current else []

        session.connection().exec_driver_sql("BEGIN")
        try:
            if verify is not None:
                verify()
            require_vector_store(session, self.store)
            matches = {}
            if ranked:
                rows = session.execute(current_chunks(select(KnowledgeDocument, KnowledgeVersion, KnowledgeChunk))
                                       .join(KnowledgeVersion, and_(KnowledgeVersion.document_id == KnowledgeChunk.document_id,
                                                                    KnowledgeVersion.version == KnowledgeChunk.version))
                                       .where(tuple_(KnowledgeChunk.document_id, KnowledgeChunk.version,
                                                     KnowledgeChunk.number).in_(ranked), *(source.conditions() if source else ())))
                matches = {(chunk.document_id, chunk.version, chunk.number): source_view(document, version, chunk)
                           for document, version, chunk in rows}
            result = {"matches": [matches[key] for key in ranked if key in matches], "retrieval": {"mode": "vector"}}
            if source:
                present = bool(matches) or source.present(session)
                result["source_scope"] = {**source.fields(), "status": "present" if present else "missing"}
            return result
        finally:
            session.rollback()


def local_knowledge_vector_index(embedding, store: ChromaEventIndex, scope: UUID) -> KnowledgeVectorSearch:
    model, revision, directory = embedding
    return KnowledgeVectorSearch(FastEmbedEncoder(model_name=model, revision=revision, model_directory=directory,
                                                  threads=1), store, scope)


def run_knowledge_vector_index(sessions, stop, service) -> None:
    while not stop.is_set():
        try:
            if service.fill(sessions, stop):
                continue
        except Exception as error:
            logger.warning("Knowledge vector indexing deferred (%s).", type(error).__name__)
        stop.wait(5)
