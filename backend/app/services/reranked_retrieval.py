from collections import Counter
from collections.abc import Callable
from hashlib import sha256
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.engineering import EngineeringEvent
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace, VectorInputIdentity
from app.schemas.engineering import render_event_vector_input
from app.schemas.retrieval import RerankedEventSearchHit, RerankedSearchQuery, RerankedSearchResponse, SearchQuery
from app.services.dashscope_rerank import DashScopeReranker
from app.services.engineering import EngineeringService
from app.services.retrieval import RetrievalService, summary_text
from app.services.vector_candidates import select_vector_candidates
from app.services.vector_embedding import FastEmbedEncoder
from app.services.vector_store import require_vector_store


POOL_LIMIT = 8
RRF_CONSTANT = 60


def rerank_document(event: EngineeringEvent) -> str:
    """Keep the cloud payload on the sealed title and a bounded summary."""
    return f"{event.title}\n{summary_text(event)[:1200]}"


def _eligible_events(session: Session, index: ChromaEventIndex, project_id: UUID, space: EmbeddingSpace,
                     event_ids: list[str], dense_ids: set[str]) -> dict[str, tuple[EngineeringEvent, str]]:
    semantic_ids = [event_id for event_id in event_ids if event_id in dense_ids]
    if semantic_ids:
        require_vector_store(session, index)
    ready = {job.event_id: VectorInputIdentity(job.input_format, job.input_sha256) for job in
             EngineeringRepository(session).active_ready_vector_jobs(
                 str(project_id), space.model_key, space.dimensions, event_ids=semantic_ids,
             )} if semantic_ids else {}
    events = {}
    for event in session.scalars(select(EngineeringEvent).where(
        EngineeringEvent.project_id == str(project_id), EngineeringEvent.id.in_(event_ids),
        EngineeringEvent.status == "active", EngineeringEvent.phase == "sealed",
    )):
        if event.summary is None:
            continue
        source = render_event_vector_input(event.title, event.summary)
        if event.id in dense_ids:
            identity = ready.get(event.id)
            if (identity is None or sha256(source.encode("utf-8")).hexdigest() != identity.input_sha256
                or not index.matches_input(project_id, space, UUID(event.id), identity)):
                continue
        events[event.id] = (event, source)
    return events


def reranked_search(sessions: Callable[[], Session], index: ChromaEventIndex, encoder: FastEmbedEncoder,
                    ranker: DashScopeReranker, project_id: UUID, query: RerankedSearchQuery) -> RerankedSearchResponse:
    with sessions() as session:
        retrieval = RetrievalService(EngineeringService(EngineeringRepository(session)))
        lexical = {hit.event_id: hit for hit in retrieval.search(str(project_id), SearchQuery(q=query.q, limit=POOL_LIMIT)).events}
    vector = encoder.embed_query(query.q)
    dense = [str(hit.event_id) for hit in select_vector_candidates(
        sessions, index, project_id, encoder.space, vector, limit=POOL_LIMIT,
    )]
    weights = Counter()
    for ranking in (lexical, dense):
        for rank, event_id in enumerate(ranking, start=1):
            weights[event_id] += 1 / (RRF_CONSTANT + rank)
    ordered = sorted(weights, key=lambda event_id: (-weights[event_id], event_id))[:POOL_LIMIT]
    dense_ids = set(dense)
    with sessions() as session:
        eligible = _eligible_events(session, index, project_id, encoder.space, ordered, dense_ids)
        event_ids = [event_id for event_id in ordered if event_id in eligible]
        inputs = [eligible[event_id][1] for event_id in event_ids]
        documents = [rerank_document(eligible[event_id][0]) for event_id in event_ids]
    ranked = ranker.rank(query.q, documents)
    results = []
    # Use a new snapshot after the network request and drop changed or ineligible results.
    with sessions() as session:
        current = _eligible_events(session, index, project_id, encoder.space,
                                   [event_ids[position] for position, _ in ranked], dense_ids)
        for position, score in ranked:
            event_id = event_ids[position]
            if event_id not in current or current[event_id][1] != inputs[position]:
                continue
            event = current[event_id][0]
            literal = lexical.get(event_id)
            fields = set(literal.matched_fields if literal else [])
            if event_id in dense_ids:
                fields.add("semantic")
            results.append(RerankedEventSearchHit(
                event_id=event.id, title=event.title, event_type=event.event_type, phase=event.phase, status=event.status,
                occurred_start_at=event.occurred_start_at, occurred_end_at=event.occurred_end_at,
                summary_preview=summary_text(event)[:600], score=literal.score if literal else 0,
                matched_fields=sorted(fields), matched_turn_count=literal.matched_turn_count if literal else 0,
                matches=literal.matches if literal else [], rerank_score=score,
            ))
            if len(results) == query.limit:
                break
    return RerankedSearchResponse(project_id=str(project_id), query=query.q, limit=query.limit,
                                  offset=0, total=len(results), events=results)
