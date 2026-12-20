from collections.abc import Callable, Sequence
from uuid import UUID

from sqlalchemy.orm import Session

from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace, VectorCandidate, VectorInputIdentity
from app.services.vector_store import require_vector_store


def select_vector_candidates(sessions: Callable[[], Session], index: ChromaEventIndex, project_id: UUID,
                             space: EmbeddingSpace, embedding: Sequence[float], *, limit: int = 10) -> list[VectorCandidate]:
    """Rank only SQLite-approved IDs and recheck lifecycle and provenance before returning."""
    if type(limit) is not int or limit < 1:
        raise ValueError("Candidate limit must be a positive integer.")
    with sessions() as session:
        require_vector_store(session, index)
        jobs = EngineeringRepository(session).active_ready_vector_jobs(str(project_id), space.model_key, space.dimensions)
        allowed = {UUID(job.event_id): (job.id, job.input_format, job.input_sha256) for job in jobs}
    if not allowed:
        return []
    ranked = index.query_candidates(project_id, space, embedding, limit=limit, allowed_event_ids=list(allowed))
    ranked = [candidate for candidate in ranked if candidate.event_id in allowed][:limit]
    if not ranked:
        return []

    with sessions() as session:
        repository = EngineeringRepository(session)
        with repository.write():
            require_vector_store(session, index)
            current = repository.active_ready_vector_jobs(str(project_id), space.model_key, space.dimensions,
                                                         event_ids=[str(candidate.event_id) for candidate in ranked])
            eligible = {UUID(job.event_id) for job in current
                        if allowed[UUID(job.event_id)] == (job.id, job.input_format, job.input_sha256)}
            return [candidate for candidate in ranked if candidate.event_id in eligible and index.matches_input(
                project_id, space, candidate.event_id, VectorInputIdentity(*allowed[candidate.event_id][1:]),
            )]
