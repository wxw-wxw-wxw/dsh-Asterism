from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
import json
from math import hypot, isfinite
from pathlib import Path
import re
from typing import TYPE_CHECKING, Literal
from uuid import UUID

if TYPE_CHECKING:
    from chromadb.api.models.Collection import Collection
    from app.repositories.knowledge_vector_index import ChromaKnowledgeIndex


@dataclass(frozen=True)
class EmbeddingSpace:
    """Identity of a model revision and input format that produce compatible vectors."""

    model_key: str
    dimensions: int

    def __post_init__(self) -> None:
        if not self.model_key or self.model_key.strip() != self.model_key:
            raise ValueError("Embedding model key must be nonempty and trimmed.")
        if type(self.dimensions) is not int or self.dimensions < 1:
            raise ValueError("Embedding dimensions must be a positive integer.")

    def unit_vector(self, values: Sequence[float]) -> list[float]:
        if len(values) != self.dimensions:
            raise ValueError("Embedding dimensions do not match the configured space.")
        vector = [float(value) for value in values]
        magnitude = hypot(*vector)
        if magnitude == 0 or not isfinite(magnitude):
            raise ValueError("Cosine search requires a finite, nonzero embedding.")
        return [value / magnitude for value in vector]


@dataclass(frozen=True)
class VectorCandidate:
    event_id: UUID
    distance: float


@dataclass(frozen=True)
class VectorInputIdentity:
    """Body-free provenance within one project's embedding space."""

    input_format: str
    input_sha256: str

    def __post_init__(self) -> None:
        if not self.input_format or re.fullmatch(r"[0-9a-f]{64}", self.input_sha256) is None:
            raise ValueError("Vector provenance requires an input format and a lowercase SHA-256 fingerprint.")

    def metadata(self) -> dict[str, str]:
        return {"input_format": self.input_format, "input_sha256": self.input_sha256}


def _collection_identity(project_id: UUID, space: EmbeddingSpace) -> tuple[str, dict[str, str | int]]:
    metadata = {"index_schema": 1, "project_id": str(project_id),
                "model_key": space.model_key, "dimensions": space.dimensions}
    identity = sha256(json.dumps(metadata, sort_keys=True).encode()).hexdigest()[:48]
    return f"mh-events-{identity}", metadata


def _matches_collection(collection: Collection, name: str, metadata: dict[str, str | int]) -> bool:
    config = collection.configuration_json.get("hnsw") or {}
    return collection.name == name and collection.metadata == metadata and config.get("space") == "cosine"


class ChromaEventIndex:
    """A local, body-free index of event IDs and caller-supplied embeddings."""

    def __init__(self, directory: Path, *, validate_schema_only: bool = False) -> None:
        try:
            from chromadb import PersistentClient
            from chromadb.config import Settings
        except ModuleNotFoundError as error:
            if error.name != "chromadb":
                raise
            raise RuntimeError("Install requirements-vector.txt to enable the MemoryHub vector index.") from error
        settings = Settings(anonymized_telemetry=False)
        if validate_schema_only:
            settings.migrations = "validate"
        self._client = PersistentClient(path=str(directory.resolve()), settings=settings)

    def check_ready(self) -> None:
        self._client.heartbeat()

    def close(self) -> None:
        self._client.close()

    def knowledge_chunks(self, scope: UUID) -> ChromaKnowledgeIndex:
        from app.repositories.knowledge_vector_index import ChromaKnowledgeIndex

        return ChromaKnowledgeIndex(self._client, scope)

    def store_id(self, *, create: bool = False) -> UUID | None:
        """Use the reserved collection's persistent Chroma UUID as the library identity."""
        from chromadb.errors import NotFoundError

        name = "mh-store-identity-v1"
        metadata = {"memoryhub_store_schema": 1}
        if create:
            marker = self._client.get_or_create_collection(name, metadata=metadata, embedding_function=None)
        else:
            try:
                marker = self._client.get_collection(name, embedding_function=None)
            except NotFoundError:
                return None
        if marker.metadata != metadata:
            raise RuntimeError("Invalid MemoryHub Chroma identity collection.")
        return marker.id

    def _collection(self, project_id: UUID, space: EmbeddingSpace, *, create: bool = False) -> Collection | None:
        from chromadb.errors import NotFoundError

        name, metadata = _collection_identity(project_id, space)
        try:
            if create:
                collection = self._client.get_or_create_collection(
                    name, metadata=metadata, configuration={"hnsw": {"space": "cosine"}}, embedding_function=None,
                )
            else:
                collection = self._client.get_collection(name, embedding_function=None)
        except NotFoundError:
            if create:
                raise
            return None
        if not _matches_collection(collection, name, metadata):
            raise RuntimeError("The stored Chroma collection does not match its MemoryHub scope or configuration.")
        return collection

    def event_collections(self) -> list[tuple[str, tuple[UUID, EmbeddingSpace] | None]]:
        """List only the event namespace and flag collections whose scope cannot be trusted."""
        entries = []
        for collection in self._client.list_collections():
            if not collection.name.startswith("mh-events-"):
                continue
            metadata = collection.metadata or {}
            try:
                project_id = UUID(str(metadata["project_id"]))
                space = EmbeddingSpace(str(metadata["model_key"]), metadata["dimensions"])
                name, expected = _collection_identity(project_id, space)
                scope = (project_id, space) if _matches_collection(collection, name, expected) else None
            except (KeyError, ValueError, TypeError):
                scope = None
            entries.append((collection.name, scope))
        return entries

    def event_ids(self, project_id: UUID, space: EmbeddingSpace) -> list[UUID]:
        """Inventory IDs without reading documents, vector data or input metadata."""
        collection = self._collection(project_id, space)
        if collection is None:
            return []
        ids = collection.get(include=[])["ids"]
        event_ids = [UUID(value) for value in ids]
        if any(str(event) != raw_id for event, raw_id in zip(event_ids, ids, strict=True)):
            raise RuntimeError("Chroma returned a noncanonical event ID.")
        return event_ids

    def has_event_collection(self, project_id: UUID, space: EmbeddingSpace) -> bool:
        return self._collection(project_id, space) is not None

    def upsert(self, project_id: UUID, space: EmbeddingSpace, event_id: UUID, embedding: Sequence[float], *,
               source: VectorInputIdentity | None = None) -> None:
        vector = space.unit_vector(embedding)
        collection = self._collection(project_id, space, create=True)
        assert collection is not None
        # Chroma merges metadata on upsert. A raw write must invalidate prior provenance.
        metadata = source.metadata() if source is not None else {"input_format": "", "input_sha256": ""}
        collection.upsert(ids=[str(event_id)], embeddings=[vector], metadatas=[metadata])

    def matches_input(self, project_id: UUID, space: EmbeddingSpace, event_id: UUID,
                      source: VectorInputIdentity) -> bool:
        """Read the fixed ID, checking scope, input provenance and a usable stored vector."""
        return self.input_status(project_id, space, event_id, source) == "match"

    def input_status(self, project_id: UUID, space: EmbeddingSpace, event_id: UUID,
                     source: VectorInputIdentity) -> Literal["match", "missing", "mismatch"]:
        """Distinguish a missing ID from a present record with incompatible input or embedding."""
        collection = self._collection(project_id, space)
        if collection is None:
            return "missing"
        result = collection.get(ids=[str(event_id)], include=["metadatas", "embeddings"])
        if result["ids"] == []:
            return "missing"
        metadatas, embeddings = result["metadatas"], result["embeddings"]
        if (result["ids"] != [str(event_id)] or metadatas is None or embeddings is None
                or len(metadatas) != 1 or len(embeddings) != 1):
            raise RuntimeError("Chroma did not return a complete fixed-ID readback.")
        if metadatas != [source.metadata()]:
            return "mismatch"
        try:
            space.unit_vector(embeddings[0])
        except (TypeError, ValueError, OverflowError):
            return "mismatch"
        return "match"

    def query_candidates(self, project_id: UUID, space: EmbeddingSpace, embedding: Sequence[float], *,
                         limit: int = 10, allowed_event_ids: Sequence[UUID] | None = None) -> list[VectorCandidate]:
        """Return nearest IDs from one collection. SQLite still owns event eligibility."""
        if type(limit) is not int or limit < 1:
            raise ValueError("Candidate limit must be a positive integer.")
        ids = None if allowed_event_ids is None else list(dict.fromkeys(str(event) for event in allowed_event_ids))
        if ids == []:
            return []
        vector = space.unit_vector(embedding)
        collection = self._collection(project_id, space)
        if collection is None:
            return []
        count = limit if ids is None else min(limit, len(ids))
        result = collection.query(query_embeddings=[vector], ids=ids, n_results=count, include=["distances"])
        distances = result["distances"]
        if distances is None:
            raise RuntimeError("Chroma did not return the requested distances.")
        return [VectorCandidate(UUID(event_id), distance)
                for event_id, distance in zip(result["ids"][0], distances[0], strict=True)]

    def delete(self, project_id: UUID, space: EmbeddingSpace, event_id: UUID) -> None:
        collection = self._collection(project_id, space)
        if collection is not None:
            collection.delete(ids=[str(event_id)])

    def contains(self, project_id: UUID, space: EmbeddingSpace, event_id: UUID) -> bool:
        """Check the fixed ID even if the stored embedding or provenance is invalid."""
        collection = self._collection(project_id, space)
        if collection is None:
            return False
        ids = collection.get(ids=[str(event_id)], include=[])["ids"]
        if ids == [str(event_id)]:
            return True
        if ids == []:
            return False
        raise RuntimeError("Chroma returned unexpected IDs for the deletion target.")
