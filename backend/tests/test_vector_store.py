import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.database import Base
from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob, VectorStoreBinding
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.services.vector_cleanup import VectorCleanupExecutor
from app.services.vector_store import VectorStorePairingError, bind_vector_store, require_vector_store
from tests.test_engineering import event_url
from tests.test_vector_embedding import FixtureEncoder, archived_event, claim_job, sessions
from tests.test_vector_indexing import coordinates, run_job


def test_unbound_indexing_jobs_allow_one_persistent_pairing(archived_event, sessions):
    original = Mock(spec=ChromaEventIndex)
    original.store_id.return_value = uuid4()
    other = Mock(spec=ChromaEventIndex)
    other.store_id.return_value = uuid4()
    with sessions() as session:
        assert bind_vector_store(session, original) == original.store_id.return_value
    original.store_id.assert_called_once_with(create=True)
    with sessions() as session:
        assert require_vector_store(session, original) == original.store_id.return_value
        with pytest.raises(VectorStorePairingError, match="^store_mismatch$"):
            bind_vector_store(session, other, confirm_original=True)
    other.store_id.assert_called_once_with()
    with sessions() as session:
        assert session.get(VectorStoreBinding, 1).store_id == str(original.store_id.return_value)


@pytest.mark.parametrize("deleted", [False, True])
def test_historical_bindings_and_cleanup_tasks_require_explicit_confirmation(client, archived_event, sessions, deleted):
    owner, episode = archived_event
    claim_job(sessions, owner["id"])
    if deleted:
        assert client.delete(event_url(owner, episode)).status_code == 204
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    with sessions() as session:
        with pytest.raises(VectorStorePairingError, match="^original_store_confirmation_required$"):
            bind_vector_store(session, index)
        with pytest.raises(VectorStorePairingError, match="^store_unbound$"):
            require_vector_store(session, index)
    assert index.mock_calls == []
    with sessions() as session:
        assert bind_vector_store(session, index, confirm_original=True) == index.store_id.return_value
    with sessions() as session:
        repository = EngineeringRepository(session)
        assert (repository.next_vector_cleanup_task(owner["id"]) is not None) == deleted
        assert require_vector_store(session, index) == index.store_id.return_value


def test_wrong_chroma_cannot_write_or_acknowledge_cleanup(client, archived_event, sessions, tmp_path, monkeypatch):
    pytest.importorskip("chromadb")
    owner, episode = archived_event
    original, empty = (ChromaEventIndex(tmp_path / name) for name in ("original", "empty"))
    with sessions() as session:
        bind_vector_store(session, original)
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()
    with pytest.raises(VectorStorePairingError, match="^store_mismatch$"):
        run_job(sessions, empty, claim, encoder)
    assert encoder.inputs == [] and empty.store_id() is None
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id).state == "pending"

    run_job(sessions, original, claim, encoder)
    assert client.delete(event_url(owner, episode)).status_code == 204
    assert original.contains(*coordinates(claim))
    delete = Mock(wraps=empty.delete)
    monkeypatch.setattr(empty, "delete", delete)
    with pytest.raises(VectorStorePairingError, match="^store_mismatch$"):
        VectorCleanupExecutor(sessions, empty).execute_next(owner["id"])
    delete.assert_not_called()
    assert original.contains(*coordinates(claim))
    with sessions() as session:
        assert EngineeringRepository(session).next_vector_cleanup_task(owner["id"]) is not None
    assert VectorCleanupExecutor(sessions, original).execute_next(owner["id"]) is True
    assert not original.contains(*coordinates(claim))


def test_legacy_cli_confirms_original_and_startup_accepts_its_new_path(tmp_path):
    pytest.importorskip("chromadb")
    database_url = f"sqlite:///{(tmp_path / 'legacy.db').as_posix()}"
    engine = create_engine(database_url)
    try:
        old_tables = [table for table in Base.metadata.sorted_tables if table is not VectorStoreBinding.__table__]
        Base.metadata.create_all(engine, tables=old_tables)
        with Session(engine) as session:
            session.add(EventVectorCleanupTask(project_id=str(uuid4()), event_id=str(uuid4()),
                                               model_key="fixture@1", dimensions=2))
            session.commit()
    finally:
        engine.dispose()

    original = tmp_path / "original"
    environment = {**os.environ, "MEMORYHUB_DATABASE_URL": database_url, "MEMORYHUB_CHROMA_PATH": str(original)}
    backend = Path(__file__).resolve().parents[1]

    def run(*args):
        return subprocess.run([sys.executable, *args], cwd=backend, env=environment,
                              capture_output=True, text=True, timeout=45)

    health = """
import sys
from fastapi.testclient import TestClient
from app.main import app
with TestClient(app) as client:
    assert client.get('/health').status_code == 200
    assert client.get('/health/vector-index').status_code == int(sys.argv[1])
"""
    result = run("-c", health, "503")
    assert result.returncode == 0 and "original_store_confirmation_required" in result.stderr
    assert run("-m", "app.confirm_vector_store").returncode != 0
    confirmation = run("-m", "app.confirm_vector_store", "--confirm-original")
    assert confirmation.returncode == 0, confirmation.stderr

    moved = original.rename(tmp_path / "moved-original")
    environment["MEMORYHUB_CHROMA_PATH"] = str(moved)
    result = run("-c", health, "200")
    assert result.returncode == 0, result.stderr
    assert run("-m", "app.confirm_vector_store", "--confirm-original").stdout == confirmation.stdout

    environment["MEMORYHUB_CHROMA_PATH"] = str(tmp_path / "empty")
    result = run("-c", health, "503")
    assert result.returncode == 0 and "store_mismatch" in result.stderr
    refused = run("-m", "app.confirm_vector_store", "--confirm-original")
    assert refused.returncode != 0 and "store_mismatch" in refused.stderr
