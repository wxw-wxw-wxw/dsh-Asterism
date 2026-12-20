from asyncio import to_thread
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from logging import getLogger
from pathlib import Path
from threading import Event, Thread

from fastapi import FastAPI, Request, Response

from app.api.memories import router as memories_router
from app.api.me import router as me_router
from app.api.knowledge import router as knowledge_router
from app.api.engineering import router as engineering_router
from app.api.libraries import bindings_router, router as libraries_router
from app.api.turns import router as turns_router
from app.api.retrieval import router as retrieval_router
from app.api.context_operations import router as operations_router
from app.api.event_usage import router as usage_router
from app.config import (APP_NAME, APP_VERSION, chroma_directory, knowledge_vector_search_enabled,
                        library_event_vector_search_enabled, local_embedding_config)
from app.database import SessionLocal, engine, init_db
from app.repositories.vector_index import ChromaEventIndex
from app.services.knowledge_vector_cleanup import (knowledge_vector_scope, run_daily_knowledge_reconciliation,
                                                   run_knowledge_vector_cleanup)
from app.services.knowledge_vector_search import local_knowledge_vector_index, run_knowledge_vector_index
from app.services.vector_cleanup_worker import run_vector_cleanup
from app.services.vector_indexing_worker import run_local_vector_indexing, run_vector_indexing
from app.services.vector_reconciliation_worker import run_daily_vector_reconciliation
from app.services.vector_store import VectorStorePairingError, bind_vector_store, require_vector_store


logger = getLogger(__name__)


@asynccontextmanager
async def lifespan(application: FastAPI) -> AsyncIterator[None]:
    """Initialize SQLite and the explicitly configured local vector index."""
    init_db()
    directory = chroma_directory()
    events_enabled = directory is not None or library_event_vector_search_enabled()
    knowledge_enabled = knowledge_vector_search_enabled()
    if (knowledge_enabled or events_enabled) and directory is None and engine.url.database not in (None, ":memory:"):
        directory = Path(engine.url.database + ".chroma").resolve()
    index = None
    paired = False
    knowledge_scope = None
    stop_vectors = Event()
    vector_threads = []
    application.state.vector_query_encoder = None
    application.state.knowledge_vectors = ("disabled", None)

    def publish_encoder(encoder) -> None:
        application.state.vector_query_encoder = encoder

    if directory is not None:
        try:
            index = ChromaEventIndex(directory)
            index.check_ready()
            with SessionLocal() as session:
                bind_vector_store(session, index)
        except VectorStorePairingError as error:
            logger.warning("Chroma vector operations paused (%s).", error)
        except Exception:
            logger.exception("Chroma vector storage unavailable")
        else:
            paired = True
    if paired:
        try:
            with SessionLocal() as session:
                knowledge_scope = knowledge_vector_scope(session, index, create=knowledge_enabled)
        except Exception:
            logger.exception("Knowledge Chroma namespace unavailable")
        if knowledge_scope is not None:
            vector_threads.extend([
                Thread(target=run_knowledge_vector_cleanup, args=(SessionLocal, index, knowledge_scope, stop_vectors),
                       name="asterism-knowledge-vector-cleanup"),
                Thread(target=run_daily_knowledge_reconciliation, args=(SessionLocal, index, knowledge_scope, stop_vectors),
                       name="asterism-knowledge-vector-reconciliation"),
            ])
    application.state.vector_index = index if events_enabled else None
    application.state.vector_index_configured = events_enabled
    knowledge_index = None
    if knowledge_enabled:
        application.state.knowledge_vectors = ("unavailable", None)
        try:
            knowledge_embedding = local_embedding_config()
        except ValueError as error:
            logger.warning("Knowledge vector search unavailable (%s).", error)
        else:
            if knowledge_scope is not None and knowledge_embedding is not None:
                try:
                    # Load native DLLs before Uvicorn starts request threads on Windows.
                    knowledge_index = local_knowledge_vector_index(knowledge_embedding, index, knowledge_scope)
                except Exception:
                    logger.exception("Knowledge vector encoder unavailable")
                else:
                    application.state.knowledge_vectors = ("indexing", knowledge_index)
                    vector_threads.append(Thread(target=run_knowledge_vector_index,
                                                 args=(SessionLocal, stop_vectors, knowledge_index),
                                                 name="asterism-knowledge-vector-indexing"))
    if paired and events_enabled:
        vector_threads.extend([
            Thread(target=run_vector_cleanup, args=(SessionLocal, index, stop_vectors), name="memoryhub-vector-cleanup"),
            Thread(target=run_daily_vector_reconciliation, args=(SessionLocal, index, stop_vectors),
                   name="memoryhub-vector-reconciliation"),
        ])
        if knowledge_index is not None:
            # Both workers use this local BGE model. Collections still separate their source and identity rules.
            encoder = knowledge_index.encoder
            publish_encoder(encoder)
            vector_threads.append(Thread(target=run_vector_indexing, args=(SessionLocal, index, encoder, stop_vectors),
                                         name="memoryhub-vector-indexing"))
        else:
            try:
                embedding = local_embedding_config()
            except ValueError as error:
                logger.warning("Vector indexing disabled (%s).", error)
            else:
                if embedding is not None:
                    vector_threads.append(Thread(target=run_local_vector_indexing,
                                                 args=(SessionLocal, index, stop_vectors, embedding, publish_encoder),
                                                 name="memoryhub-vector-indexing"))
    started_threads = []
    try:
        for thread in vector_threads:
            thread.start()
            started_threads.append(thread)
        yield
    finally:
        stop_vectors.set()
        for thread in started_threads:
            await to_thread(thread.join)
        application.state.vector_index = None
        application.state.vector_index_configured = False
        application.state.vector_query_encoder = None
        application.state.knowledge_vectors = ("disabled", None)
        if index is not None:
            index.close()


app = FastAPI(title=APP_NAME, version=APP_VERSION, lifespan=lifespan)
app.include_router(memories_router)
app.include_router(me_router)
app.include_router(knowledge_router)
app.include_router(engineering_router)
app.include_router(libraries_router)
app.include_router(bindings_router)
app.include_router(turns_router)
app.include_router(retrieval_router)
app.include_router(operations_router)
app.include_router(usage_router)


@app.get("/health")
def health_check() -> dict[str, str]:
    """Report whether the local API process can serve requests."""
    return {"status": "ok"}


@app.get("/health/vector-index")
def vector_index_health(request: Request, response: Response) -> dict[str, str]:
    """Report Chroma readiness independently of the core health contract."""
    response.headers["Cache-Control"] = "no-store"
    index = getattr(request.app.state, "vector_index", None)
    if index is None:
        if getattr(request.app.state, "vector_index_configured", False):
            response.status_code = 503
            return {"status": "unavailable"}
        return {"status": "disabled"}
    try:
        index.check_ready()
        with SessionLocal() as session:
            require_vector_store(session, index)
    except Exception:
        response.status_code = 503
        return {"status": "unavailable"}
    return {"status": "ready"}
