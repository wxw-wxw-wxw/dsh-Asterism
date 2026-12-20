from __future__ import annotations

from collections.abc import Sequence
from hashlib import sha256
import json
from typing import TYPE_CHECKING
from uuid import UUID

from app.repositories.vector_index import EmbeddingSpace, _matches_collection

if TYPE_CHECKING:
    from chromadb.api import ClientAPI
    from chromadb.api.models.Collection import Collection


ChunkKey = tuple[str, int, int]
PREFIX = "mh-knowledge-"


def vector_id(key: ChunkKey) -> str:
    document, version, number = key
    return f"{document}:{version}:{number}"


def chunk_key(raw: str) -> ChunkKey:
    document, version, number = raw.split(":")
    key = str(UUID(document)), int(version), int(number)
    if key[1] < 1 or key[2] < 1 or vector_id(key) != raw:
        raise ValueError("Invalid Knowledge chunk vector ID.")
    return key


class ChromaKnowledgeIndex:
    """Document passage vectors and IDs in a namespace separate from engineering events."""

    def __init__(self, client: ClientAPI, scope: UUID):
        self.client = client
        self.scope = scope
        self.prefix = f"{PREFIX}{scope.hex}-"

    def _identity(self, space: EmbeddingSpace):
        metadata = {"index_schema": 1, "input_format": "chunk-text-v1", "scope_id": str(self.scope),
                    "model_key": space.model_key, "dimensions": space.dimensions}
        return self.prefix + sha256(json.dumps(metadata, sort_keys=True).encode()).hexdigest()[:16], metadata

    def _collection(self, space: EmbeddingSpace, *, create: bool = False) -> Collection | None:
        from chromadb.errors import NotFoundError

        name, metadata = self._identity(space)
        if create:
            collection = self.client.get_or_create_collection(
                name, metadata=metadata, configuration={"hnsw": {"space": "cosine"}}, embedding_function=None,
            )
        else:
            try:
                collection = self.client.get_collection(name, embedding_function=None)
            except NotFoundError:
                return None
        if not _matches_collection(collection, name, metadata):
            raise RuntimeError("Invalid Knowledge Chroma collection identity.")
        return collection

    def _collections(self):
        for collection in self.client.list_collections():
            if collection.name.startswith(self.prefix):
                metadata = collection.metadata or {}
                space = EmbeddingSpace(metadata["model_key"], metadata["dimensions"])
                name, expected = self._identity(space)
                if not _matches_collection(collection, name, expected):
                    raise RuntimeError("Invalid Knowledge Chroma collection identity.")
                yield collection

    def indexed(self, space: EmbeddingSpace) -> set[ChunkKey]:
        collection = self._collection(space)
        return set() if collection is None else {chunk_key(raw) for raw in collection.get(include=[])["ids"]}

    def upsert(self, space: EmbeddingSpace, records: Sequence[tuple[ChunkKey, Sequence[float]]]) -> None:
        if not records:
            return
        collection = self._collection(space, create=True)
        collection.upsert(ids=[vector_id(key) for key, _ in records],
                          embeddings=[space.unit_vector(values) for _, values in records],
                          metadatas=[{"document_id": key[0], "version": key[1]} for key, _ in records])

    def query(self, space: EmbeddingSpace, embedding: Sequence[float], allowed: set[ChunkKey], limit: int) -> list[ChunkKey]:
        if not allowed:
            return []
        collection = self._collection(space)
        if collection is None:
            return []
        result = collection.query(query_embeddings=[space.unit_vector(embedding)],
                                  ids=[vector_id(key) for key in sorted(allowed)],
                                  n_results=min(limit, len(allowed)), include=[])
        keys = [chunk_key(raw) for raw in result["ids"][0]]
        if any(key not in allowed for key in keys):
            raise RuntimeError("Chroma returned a Knowledge chunk outside the current SQLite versions.")
        return keys

    def inventory(self) -> set[ChunkKey]:
        return {chunk_key(raw) for collection in self._collections() for raw in collection.get(include=[])["ids"]}

    def delete(self, target: ChunkKey) -> None:
        document, version, number = target
        for collection in list(self._collections()):
            if number:
                ids = [vector_id(target)]
            else:
                ids = collection.get(where={"$and": [{"document_id": document}, {"version": version}]}, include=[])["ids"]
                if any(chunk_key(raw)[:2] != (document, version) for raw in ids):
                    raise RuntimeError("Chroma returned IDs outside the exact Knowledge deletion target.")
            for offset in range(0, len(ids), 500):
                batch = ids[offset:offset + 500]
                collection.delete(ids=batch)
                if collection.get(ids=batch, include=[])["ids"]:
                    raise RuntimeError("Knowledge vector deletion did not remove the requested IDs.")
