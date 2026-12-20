from collections.abc import Callable, Sequence
from pathlib import Path
from threading import Lock
from typing import Protocol

from sqlalchemy.orm import Session

from app.models.event_vector_job import VECTOR_INPUT_FORMAT
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import EmbeddingSpace
from app.services.engineering import ClaimedVectorJob, EngineeringConflictError, EngineeringService


class PassageEncoder(Protocol):
    @property
    def space(self) -> EmbeddingSpace: ...

    def embed_passage(self, text: str) -> Sequence[float]: ...


class FastEmbedEncoder:
    """Load one explicitly selected local model snapshot for CPU inference."""

    def __init__(self, *, model_name: str, revision: str, model_directory: Path, threads: int | None = None) -> None:
        if not revision or revision.strip() != revision or not model_directory.is_dir():
            raise ValueError("FastEmbed requires a model revision and an existing local snapshot directory.")
        try:
            from fastembed import TextEmbedding
        except ModuleNotFoundError as error:
            if error.name != "fastembed":
                raise
            raise RuntimeError("Install requirements-embedding.txt to use the FastEmbed encoder.") from error

        model = next((entry for entry in TextEmbedding.list_supported_models() if entry["model"] == model_name), None)
        if model is None:
            raise ValueError("The configured model is not supported by FastEmbed.")
        self.space = EmbeddingSpace(f"fastembed:{model_name}@{revision}:{VECTOR_INPUT_FORMAT}", model["dim"])
        self._model = TextEmbedding(
            model_name=model_name, providers=["CPUExecutionProvider"],
            specific_model_path=str(model_directory.resolve(strict=True)), local_files_only=True, threads=threads,
        )
        self._lock = Lock()

    def embed_passage(self, text: str) -> Sequence[float]:
        with self._lock:
            (vector,) = self._model.passage_embed([text])
        return vector.tolist()

    def embed_query(self, text: str) -> Sequence[float]:
        with self._lock:
            (vector,) = self._model.query_embed([text])
        return vector.tolist()


class VectorEmbeddingError(Exception):
    """An attempt failed with a body-free reason suitable for task state."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class VectorJobEmbeddingExecutor:
    """Generate one claimed job's vector without holding SQLite open during inference."""

    def __init__(self, sessions: Callable[[], Session], encoder: PassageEncoder) -> None:
        self._sessions = sessions
        self._encoder = encoder

    def execute(self, claim: ClaimedVectorJob) -> tuple[float, ...]:
        if self._encoder.space != claim.space:
            raise EngineeringConflictError("The configured encoder does not match the claimed embedding space.")
        with self._sessions() as session:
            input_text = EngineeringService(EngineeringRepository(session)).vector_job_embedding_input(claim)

        try:
            vector = self._encode(input_text, claim.space)
        except VectorEmbeddingError as error:
            with self._sessions() as session:
                service = EngineeringService(EngineeringRepository(session))
                service.vector_job_embedding_input(claim)
                service.record_vector_job_failure(claim.project_id, claim.job_id, stage="embedding",
                                                  code=error.code, claim_token=claim.token)
            raise

        with self._sessions() as session:
            EngineeringService(EngineeringRepository(session)).vector_job_embedding_input(claim)
        return vector

    def _encode(self, input_text: str, space: EmbeddingSpace) -> tuple[float, ...]:
        try:
            values = self._encoder.embed_passage(input_text)
        except Exception:
            raise VectorEmbeddingError("encoding_failed") from None
        try:
            return tuple(space.unit_vector(values))
        except (TypeError, ValueError, OverflowError):
            raise VectorEmbeddingError("invalid_embedding") from None
