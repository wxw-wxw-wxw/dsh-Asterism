from collections.abc import Callable
from uuid import UUID

from sqlalchemy.orm import Session

from app.models.event_vector_job import VectorFailureStage
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex, VectorInputIdentity
from app.services.engineering import ClaimedVectorJob, EngineeringService
from app.services.vector_embedding import VectorJobEmbeddingExecutor
from app.services.vector_store import require_vector_store


class VectorIndexingError(Exception):
    """A Chroma attempt failed with a body-free stage and code."""

    def __init__(self, stage: VectorFailureStage, code: str) -> None:
        self.stage = stage
        self.code = code
        super().__init__(f"{stage}/{code}")


class VectorJobIndexer:
    """Reconcile one pending claim, generating a vector only if the fixed ID needs a write."""

    def __init__(self, sessions: Callable[[], Session], index: ChromaEventIndex,
                 embedding: VectorJobEmbeddingExecutor) -> None:
        self._sessions = sessions
        self._index = index
        self._embedding = embedding

    def execute(self, claim: ClaimedVectorJob) -> None:
        if not self._verify_and_finish(claim):
            vector = self._embedding.execute(claim)
            self._verify_and_finish(claim, vector)

    def _verify_and_finish(self, claim: ClaimedVectorJob, vector: tuple[float, ...] | None = None) -> bool:
        failure = None
        with self._sessions() as session:
            repository = EngineeringRepository(session)
            service = EngineeringService(repository)
            # Serialize the local Chroma write with event deletion and lease turnover.
            # Inference runs between these write windows with no SQLite reservation.
            with repository.write():
                service.vector_job_embedding_input(claim)
                require_vector_store(session, self._index)
                project_id, event_id = UUID(claim.project_id), UUID(claim.event_id)
                source = VectorInputIdentity(claim.input_format, claim.input_sha256)
                write_failed = False
                if vector is not None:
                    try:
                        self._index.upsert(project_id, claim.space, event_id, vector, source=source)
                    except Exception:
                        write_failed = True
                try:
                    verified = self._index.matches_input(project_id, claim.space, event_id, source)
                except Exception:
                    verified = False
                    failure = VectorIndexingError("chroma_verify", "read_failed")
                if verified:
                    service.complete_vector_job(claim)
                elif failure is None and vector is not None:
                    failure = (VectorIndexingError("chroma_write", "upsert_failed") if write_failed
                               else VectorIndexingError("chroma_verify", "readback_mismatch"))
                if failure is not None:
                    service.record_vector_job_failure(claim.project_id, claim.job_id, stage=failure.stage,
                                                      code=failure.code, claim_token=claim.token,
                                                      verification_pending=failure.code == "read_failed")
        if failure is not None:
            raise failure
        return verified
