import re
from collections.abc import Callable
from logging import getLogger
from math import isfinite
from uuid import UUID

from sqlalchemy.orm import Session

from app.repositories.vector_index import ChromaEventIndex
from app.schemas.retrieval import EventSearchHit, EventSearchResponse, SearchQuery
from app.services.retrieval import RetrievalService, summary_text
from app.services.vector_candidates import select_vector_candidates
from app.services.vector_embedding import FastEmbedEncoder


logger = getLogger(__name__)
EXACT_IDENTIFIER = re.compile(r"[\w-]+(?:[./\\:][\w.-]+)+|[A-Z][A-Z0-9_]{2,}|\d+")
MAX_SEMANTIC_DISTANCE = 0.5
RECALL_PAGE_SIZE = 3
SEMANTIC_ONLY_SLOTS = 2


def search_with_summary_vectors(retrieval: RetrievalService, project_id: str, query: SearchQuery, source_base: str,
                                sessions: Callable[[], Session], index: ChromaEventIndex | None,
                                encoder: FastEmbedEncoder | None) -> EventSearchResponse:
    literal = retrieval.search(project_id, query, source_base=source_base)
    if (index is None or encoder is None or literal.total >= RECALL_PAGE_SIZE
            or query.channel != "all" or query.event_id or query.after or query.before or query.event_type
            or EXACT_IDENTIFIER.fullmatch(query.q) or query.offset >= RECALL_PAGE_SIZE):
        return literal
    if retrieval.core.library(project_id).library_kind not in ("project", "custom"):
        return literal

    try:
        # Reuse the SQL allowlist and revalidation before considering any Chroma candidate.
        candidates = select_vector_candidates(sessions, index, UUID(project_id), encoder.space,
                                              encoder.embed_query(query.q), limit=8)
    except Exception as error:
        logger.warning("Library summary vector lookup unavailable (%s).", type(error).__name__)
        return literal

    # Fill spare slots only. Keep the literal ranking and turn-level evidence intact.
    first_page = literal if query.offset == 0 and len(literal.events) == literal.total else retrieval.search(
        project_id, query.model_copy(update={"offset": 0, "limit": RECALL_PAGE_SIZE}), source_base=source_base)
    if first_page.total >= RECALL_PAGE_SIZE:
        return literal
    events = list(first_page.events)
    seen = {hit.event_id for hit in events}
    target_size = len(events) + min(SEMANTIC_ONLY_SLOTS if not events else 1, RECALL_PAGE_SIZE - len(events))
    for candidate in candidates:
        event_id = str(candidate.event_id)
        if event_id in seen or not isfinite(candidate.distance) or candidate.distance > MAX_SEMANTIC_DISTANCE:
            continue
        event = retrieval.repository.get_event(project_id, event_id)
        if event is None or event.status != "active" or event.phase != "sealed" or event.summary is None:
            continue
        events.append(EventSearchHit(event_id=event.id, title=event.title, event_type=event.event_type,
            status=event.status, phase=event.phase, occurred_start_at=event.occurred_start_at,
            occurred_end_at=event.occurred_end_at, summary_preview=summary_text(event)[:600], score=0,
            matched_fields=["semantic"], matched_turn_count=0, matches=[]))
        seen.add(event_id)
        if len(events) == target_size:
            break
    return literal.model_copy(update={"total": len(events), "events": events[query.offset:query.offset + query.limit]})
