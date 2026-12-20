import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest

from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace


pytest.importorskip("chromadb")


def test_chroma_queries_are_project_and_model_scoped_and_writes_are_repeatable(tmp_path):
    index = ChromaEventIndex(tmp_path / "chroma")
    project, other_project, event, other_event = (uuid4() for _ in range(4))
    space = EmbeddingSpace("fixture@1", 2)
    new_revision = EmbeddingSpace("fixture@2", 2)
    other_dimension = EmbeddingSpace("fixture@1", 3)

    assert index.query_candidates(project, space, [1, 0]) == []
    index.delete(project, space, event)
    index.upsert(project, space, event, [1, 0])
    index.upsert(project, space, event, [0, 2])
    index.upsert(project, space, other_event, [-1, 0])
    index.upsert(other_project, space, event, [1, 0])
    index.upsert(project, new_revision, other_event, [1, 0])
    index.upsert(project, other_dimension, other_event, [1, 0, 0])

    result = index.query_candidates(project, space, [0, 1])
    assert [candidate.event_id for candidate in result] == [event, other_event]
    assert result[0].distance == pytest.approx(0)
    assert index.query_candidates(project, space, [0, 1], limit=1) == result[:1]
    assert index.query_candidates(project, space, [1, 0])[0].distance == pytest.approx(1)
    assert index.query_candidates(other_project, space, [1, 0])[0].distance == pytest.approx(0)
    assert index.query_candidates(project, new_revision, [1, 0])[0].event_id == other_event
    assert index.query_candidates(project, other_dimension, [1, 0, 0])[0].event_id == other_event

    index.delete(project, space, event)
    index.delete(project, space, event)
    assert [candidate.event_id for candidate in index.query_candidates(project, space, [0, 1])] == [other_event]
    index.delete(project, space, other_event)
    assert index.query_candidates(project, space, [0, 1]) == []
    assert index.query_candidates(other_project, space, [1, 0])[0].event_id == event


@pytest.mark.parametrize("embedding", ([1], [0, 0], [float("nan"), 1], [float("inf"), 1]))
def test_chroma_rejects_invalid_embeddings(tmp_path, embedding):
    index = ChromaEventIndex(tmp_path / "chroma")
    project, event = uuid4(), uuid4()
    space = EmbeddingSpace("fixture@1", 2)
    with pytest.raises(ValueError):
        index.upsert(project, space, event, embedding)
    with pytest.raises(ValueError):
        index.query_candidates(project, space, embedding)


def test_fastapi_reopens_persisted_chroma_in_a_new_process(tmp_path):
    environment = {**os.environ, "MEMORYHUB_CHROMA_PATH": str(tmp_path / "chroma"),
                   "MEMORYHUB_DATABASE_URL": f"sqlite:///{(tmp_path / 'memory.db').as_posix()}"}
    common = """
from uuid import UUID
from fastapi.testclient import TestClient
from app.main import app
from app.repositories.vector_index import EmbeddingSpace, VectorInputIdentity

project_id = UUID(int=1)
event_id = UUID(int=2)
space = EmbeddingSpace('fixture@1', 2)
source = VectorInputIdentity('title-summary-v1', 'a' * 64)
with TestClient(app) as client:
    assert client.get('/health').json() == {'status': 'ok'}
    assert client.get('/health/vector-index').json() == {'status': 'ready'}
    index = app.state.vector_index
"""
    commands = [
        "    index.upsert(project_id, space, event_id, [1, 0], source=source)\n",
        "    assert index.matches_input(project_id, space, event_id, source)\n"
        "    assert index.query_candidates(project_id, space, [1, 0])[0].event_id == event_id\n"
        "    index.delete(project_id, space, event_id)\n",
        "    assert not index.matches_input(project_id, space, event_id, source)\n"
        "    assert index.query_candidates(project_id, space, [1, 0]) == []\n",
    ]
    for command in commands:
        result = subprocess.run([sys.executable, "-c", common + command], cwd=Path(__file__).resolve().parents[1],
                                env=environment, capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stderr
