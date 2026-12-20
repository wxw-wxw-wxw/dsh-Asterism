from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier

import pytest
from sqlalchemy import create_engine, event as sqlalchemy_event, inspect, select
from sqlalchemy.orm import Session

from app import database
from app.database import Base, configure_sqlite_foreign_keys
from app.models.event_vector_job import EventVectorJob, EventVectorJobClaim
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import EmbeddingSpace
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, RecordBatch
from app.services import engineering
from app.services.engineering import EngineeringConflictError, EngineeringNotFoundError, EngineeringService
from tests.test_engineering import SUMMARY, append, batch, event, event_url, project, seal


SPACE = EmbeddingSpace("fixture@1", 2)
LEASE = timedelta(seconds=30)
START = datetime(2026, 11, 11, tzinfo=timezone.utc)


def sealed_event(client, owner):
    episode = event(client, owner)
    append(client, owner, episode)
    assert seal(client, owner, episode).status_code == 200
    return episode


def test_claim_binds_once_and_old_tokens_cannot_report_failure(client, db_session, tmp_path, monkeypatch):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    episode = sealed_event(client, owner)
    sealed_event(client, foreign)
    assert client.post(event_url(owner, episode) + "/release").status_code == 200
    service = EngineeringService(EngineeringRepository(db_session))
    monkeypatch.setattr(engineering, "utc_now", lambda: START)

    first = service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    assert (first.project_id, first.event_id, first.space, first.expires_at) == (owner["id"], episode["id"], SPACE, START + LEASE)
    assert len(first.input_sha256) == 64 and first.input_format == "title-summary-v1"
    assert service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE) is None
    with pytest.raises(EngineeringConflictError):
        service.record_vector_job_failure(owner["id"], first.job_id, stage="embedding", code="timeout")

    monkeypatch.setattr(engineering, "utc_now", lambda: START + LEASE)
    with pytest.raises(EngineeringConflictError):
        service.record_vector_job_failure(owner["id"], first.job_id, stage="embedding", code="timeout", claim_token=first.token)
    assert service.claim_next_vector_job(owner["id"], EmbeddingSpace("fixture@2", 2), lease_for=LEASE) is None
    assert service.claim_next_vector_job(owner["id"], EmbeddingSpace(SPACE.model_key, 3), lease_for=LEASE) is None
    second = service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    assert second.job_id == first.job_id and second.token != first.token
    with pytest.raises(EngineeringConflictError):
        service.record_vector_job_failure(owner["id"], first.job_id, stage="embedding", code="timeout", claim_token=first.token)
    failed = service.record_vector_job_failure(owner["id"], second.job_id, stage="embedding", code="timeout",
                                               claim_token=second.token)
    assert (failed.state, failed.model_key, failed.dimensions, failed.last_error_code) == ("failed", SPACE.model_key, 2, "timeout")
    assert db_session.get(EventVectorJobClaim, second.job_id) is None
    with pytest.raises(EngineeringConflictError):
        service.record_vector_job_failure(owner["id"], second.job_id, stage="embedding", code="timeout", claim_token=second.token)
    assert service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE) is None


def test_claim_ignores_an_unbound_duplicate_for_an_existing_model_job(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner)
    initial = db_session.scalar(select(EventVectorJob))
    db_session.add(EventVectorJob(project_id=initial.project_id, event_id=initial.event_id, input_format=initial.input_format,
                                  input_sha256=initial.input_sha256, model_key=SPACE.model_key,
                                  dimensions=SPACE.dimensions, state="ready"))
    db_session.commit()
    service = EngineeringService(EngineeringRepository(db_session))
    assert service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE) is None
    new_space = EmbeddingSpace("fixture@2", SPACE.dimensions)
    claim = service.claim_next_vector_job(owner["id"], new_space, lease_for=LEASE)
    assert (claim.job_id, claim.event_id, claim.space) == (initial.id, episode["id"], new_space)


def test_delete_cascades_the_job_and_its_claim(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner)
    service = EngineeringService(EngineeringRepository(db_session))
    claim = service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    assert client.delete(event_url(owner, episode)).status_code == 204
    assert db_session.get(EventVectorJobClaim, claim.job_id, populate_existing=True) is None
    with pytest.raises(EngineeringNotFoundError):
        service.record_vector_job_failure(owner["id"], claim.job_id, stage="chroma_write", code="timeout", claim_token=claim.token)
    assert service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE) is None


def test_claim_failure_rolls_back_model_binding_and_token(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner)
    service = EngineeringService(EngineeringRepository(db_session))

    def fail_after_flush(session, _context):
        if any(isinstance(row, EventVectorJobClaim) for row in session.new):
            raise RuntimeError("forced claim transaction failure")

    sqlalchemy_event.listen(db_session, "after_flush", fail_after_flush)
    try:
        with pytest.raises(RuntimeError, match="forced claim transaction failure"):
            service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    finally:
        sqlalchemy_event.remove(db_session, "after_flush", fail_after_flush)
    stored = db_session.scalar(select(EventVectorJob))
    assert stored.model_key is None and stored.dimensions is None
    assert db_session.get(EventVectorJobClaim, stored.id) is None
    other_space = EmbeddingSpace("fixture@2", 2)
    claimed = service.claim_next_vector_job(owner["id"], other_space, lease_for=LEASE)
    assert (claimed.event_id, claimed.space) == (episode["id"], other_space)


def test_two_connections_claim_once_and_reopen_recovers_after_expiration(tmp_path, monkeypatch):
    database_url = f"sqlite:///{(tmp_path / 'claims.db').as_posix()}"
    engine = create_engine(database_url)
    configure_sqlite_foreign_keys(engine)
    old_tables = [table for table in Base.metadata.sorted_tables if table is not EventVectorJobClaim.__table__]
    Base.metadata.create_all(engine, tables=old_tables)
    monkeypatch.setattr(database, "engine", engine)
    root = tmp_path / "workspace"
    root.mkdir()
    try:
        with Session(engine, autoflush=False) as db:
            service = EngineeringService(EngineeringRepository(db))
            owner = service.create_project(ProjectCreate(name="Owner", root_path=str(root), capture_enabled=True))
            project_id = owner.id
            episode = service.create_event(project_id, EventCreate(title="Old job"))
            event_id = episode.id
            service.append_records(project_id, event_id, RecordBatch.model_validate(batch({"root_path": str(root)})))
            service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
        assert not inspect(engine).has_table(EventVectorJobClaim.__tablename__)
        database.init_db()
        monkeypatch.setattr(engineering, "utc_now", lambda: START)
        barrier = Barrier(2, timeout=10)

        def claim_from_connection():
            with Session(engine, autoflush=False) as db:
                barrier.wait()
                return EngineeringService(EngineeringRepository(db)).claim_next_vector_job(project_id, SPACE, lease_for=LEASE)

        with ThreadPoolExecutor(max_workers=2) as workers:
            results = [workers.submit(claim_from_connection) for _ in range(2)]
            claims = [future.result(timeout=15) for future in results]
        winners = [claim for claim in claims if claim is not None]
        assert len(winners) == 1 and winners[0].event_id == event_id
    finally:
        engine.dispose()

    reopened = create_engine(database_url)
    configure_sqlite_foreign_keys(reopened)
    try:
        with Session(reopened, autoflush=False) as db:
            service = EngineeringService(EngineeringRepository(db))
            assert service.claim_next_vector_job(project_id, SPACE, lease_for=LEASE) is None
            monkeypatch.setattr(engineering, "utc_now", lambda: START + LEASE)
            recovered = service.claim_next_vector_job(project_id, SPACE, lease_for=LEASE)
            assert recovered.job_id == winners[0].job_id and recovered.token != winners[0].token
    finally:
        reopened.dispose()
