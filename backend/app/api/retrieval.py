from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response

from app.api.engineering import PageLimit, PageOffset, ServiceDependency
from app.database import SessionLocal
from app.schemas.engineering import Label, RecordResponse
from app.schemas.retrieval import (EventSearchResponse, EventSourcePage, RerankedSearchQuery, RerankedSearchResponse,
                                   RetrievalTerms, SearchQuery, SourceCursor, TurnLookupResponse, TurnSearchResponse)
from app.services.dashscope_rerank import DashScopeReranker, RerankUnavailable
from app.services.reranked_retrieval import reranked_search
from app.services.retrieval import RetrievalService
from app.services.vector_store import VectorStorePairingError


router = APIRouter(prefix="/projects/{project_id}", tags=["engineering-search"])


def retrieval_service(core: ServiceDependency) -> RetrievalService:
    return RetrievalService(core)


RetrievalDependency = Annotated[RetrievalService, Depends(retrieval_service)]
SessionPath = Annotated[str, Path(min_length=1, max_length=255)]
EndPath = Annotated[int, Path(ge=0)]


@router.get("/search", response_model=EventSearchResponse)
def search(project_id: str, query: Annotated[SearchQuery, Query()], service: RetrievalDependency):
    return service.search(project_id, query)


@router.get("/search/reranked", response_model=RerankedSearchResponse)
def search_reranked(project_id: UUID, query: Annotated[RerankedSearchQuery, Query()], request: Request,
                    response: Response, service: ServiceDependency):
    service.project(str(project_id))
    index = getattr(request.app.state, "vector_index", None)
    encoder = getattr(request.app.state, "vector_query_encoder", None)
    if index is None or encoder is None:
        raise HTTPException(503, "Reranked search is unavailable.")
    try:
        ranker = DashScopeReranker.from_environment()
        result = reranked_search(SessionLocal, index, encoder, ranker, project_id, query)
    except (RerankUnavailable, VectorStorePairingError):
        raise HTTPException(503, "Reranked search is unavailable.") from None
    response.headers["Cache-Control"] = "no-store"
    return result


@router.get("/events/{event_id}/source-page", response_model=EventSourcePage)
def source_page(project_id: str, event_id: str, cursor: Annotated[SourceCursor, Query()],
                service: RetrievalDependency, response: Response) -> EventSourcePage:
    response.headers["Cache-Control"] = "no-store"
    return service.source_page(project_id, event_id, cursor)


@router.get("/events/{event_id}/turns/{session_id}/{end_seq}", response_model=TurnLookupResponse,
            response_model_exclude_unset=True)
def metadata(project_id: str, event_id: str, session_id: SessionPath, end_seq: EndPath, service: RetrievalDependency,
             q: Annotated[Label | None, Query(max_length=200)] = None):
    turn = service.turn(project_id, event_id, session_id, end_seq)
    details = TurnLookupResponse.model_validate(turn)
    if q is not None:
        details.source_anchor = service.source_anchor(turn, q)
    return details


@router.put("/events/{event_id}/turns/{session_id}/{end_seq}/terms", response_model=TurnSearchResponse)
def update(project_id: str, event_id: str, session_id: SessionPath, end_seq: EndPath,
           payload: RetrievalTerms, service: RetrievalDependency):
    return service.update_terms(project_id, event_id, session_id, end_seq, payload)


@router.get("/events/{event_id}/turns/{session_id}/{end_seq}/records", response_model=list[RecordResponse])
def records(project_id: str, event_id: str, session_id: SessionPath, end_seq: EndPath,
            service: RetrievalDependency, limit: PageLimit = 50, offset: PageOffset = 0):
    return [RecordResponse.model_validate(row) for row in service.records(project_id, event_id, session_id, end_seq, limit, offset)]
