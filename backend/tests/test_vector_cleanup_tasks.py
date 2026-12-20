from uuid import UUID

import pytest
from sqlalchemy import create_engine, event as sqlalchemy_event, inspect, select
from sqlalchemy.orm import Session

from app import database
from app.database import Base, configure_sqlite_foreign_keys
from app.models.engineering import EngineeringEvent, EventRecord
from app.models.event_vector_job import EventVectorCleanupTask, EventVectorJob, EventVectorJobClaim
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import EmbeddingSpace
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, RecordBatch
from app.services.engineering import EngineeringService
from tests.test_engineering import SUMMARY, append, batch, event, event_url, project, seal
from tests.test_event_vector_job_claims import LEASE, SPACE, sealed_event
from tests.test_vector_embedding import FixtureEncoder, claim_job, sessions
from tests.test_vector_indexing import coordinates, index, run_job, source_identity


def test_delete_registers_each_bound_space_once_and_preserves_project_scope(client, db_session, tmp_path):
    repository = EngineeringRepository(db_session)
    service = EngineeringService(repository)
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    episode = sealed_event(client, owner)
    other = sealed_event(client, foreign)
    claim = service.claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    foreign_claim = service.claim_next_vector_job(foreign["id"], SPACE, lease_for=LEASE)

    # Several inputs in the same space still point to one Chroma record.
    db_session.add_all([
        EventVectorJob(project_id=claim.project_id, event_id=claim.event_id, input_sha256="1" * 64,
                       model_key=SPACE.model_key, dimensions=SPACE.dimensions, state="ready"),
        EventVectorJob(project_id=claim.project_id, event_id=claim.event_id, input_sha256="2" * 64,
                       model_key="fixture@2", dimensions=2, state="failed", last_error_stage="chroma_verify",
                       last_error_code="readback_mismatch", last_failed_at=utc_now()),
        EventVectorJob(project_id=claim.project_id, event_id=claim.event_id, input_sha256="3" * 64,
                       model_key=SPACE.model_key, dimensions=3, state="ready"),
        EventVectorJob(project_id=claim.project_id, event_id=claim.event_id, input_sha256="4" * 64),
    ])
    db_session.commit()

    url = event_url(owner, episode)
    assert client.delete(event_url(foreign, episode)).status_code == 404
    assert client.delete(url, params={"expected_updated_at": "2000-01-01T00:00:00Z"}).status_code == 409
    for action in ("release", "reactivate"):
        assert client.post(f"{url}/{action}").status_code == 200
        assert repository.next_vector_cleanup_task(owner["id"]) is None
    assert client.post(url + "/release").status_code == 200
    assert client.delete(url).status_code == 204
    assert client.get(url).status_code == client.delete(url).status_code == 404
    assert client.get(event_url(foreign, other)).status_code == 200
    assert db_session.get(EventVectorJobClaim, claim.job_id, populate_existing=True) is None
    assert db_session.get(EventVectorJobClaim, foreign_claim.job_id, populate_existing=True) is not None

    targets = list(db_session.scalars(select(EventVectorCleanupTask)))
    assert {(row.project_id, row.event_id, row.model_key, row.dimensions) for row in targets} == {
        (owner["id"], episode["id"], SPACE.model_key, SPACE.dimensions),
        (owner["id"], episode["id"], SPACE.model_key, 3),
        (owner["id"], episode["id"], "fixture@2", 2),
    }
    assert repository.next_vector_cleanup_task(foreign["id"]) is None


@pytest.mark.parametrize("sealed", [False, True])
def test_delete_without_a_bound_space_has_no_exact_target(client, db_session, tmp_path, sealed):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner) if sealed else event(client, owner)
    assert client.delete(event_url(owner, episode)).status_code == 204
    assert EngineeringRepository(db_session).next_vector_cleanup_task(owner["id"]) is None


def test_failed_delete_rolls_back_flushed_cleanup_target_and_event(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner)
    repository = EngineeringRepository(db_session)
    claim = EngineeringService(repository).claim_next_vector_job(owner["id"], SPACE, lease_for=LEASE)
    url = event_url(owner, episode)

    def fail_after_flush(session, _):
        connection = session.connection()
        assert connection.scalar(select(EventVectorCleanupTask.event_id)) == episode["id"]
        assert connection.scalar(select(EngineeringEvent.id)) is None
        raise RuntimeError("forced cleanup transaction rollback")

    sqlalchemy_event.listen(db_session, "after_flush", fail_after_flush)
    try:
        with pytest.raises(RuntimeError, match="forced cleanup transaction rollback"):
            client.delete(url)
    finally:
        sqlalchemy_event.remove(db_session, "after_flush", fail_after_flush)
    assert client.get(url).status_code == 200
    assert db_session.scalar(select(EventRecord.event_id)) == episode["id"]
    assert db_session.get(EventVectorJobClaim, claim.job_id, populate_existing=True) is not None
    assert repository.next_vector_cleanup_task(owner["id"]) is None
    assert client.delete(url).status_code == 204
    assert repository.next_vector_cleanup_task(owner["id"]).event_id == episode["id"]


def test_old_database_adds_cleanup_table_and_reopen_recovers_target(tmp_path, monkeypatch):
    database_url = f"sqlite:///{(tmp_path / 'old.db').as_posix()}"
    engine = create_engine(database_url)
    configure_sqlite_foreign_keys(engine)
    monkeypatch.setattr(database, "engine", engine)
    cleanup_table = EventVectorCleanupTask.__table__
    root = tmp_path / "project"
    root.mkdir()
    try:
        Base.metadata.create_all(engine, tables=[table for table in Base.metadata.sorted_tables if table is not cleanup_table])
        with Session(engine, autoflush=False) as session:
            service = EngineeringService(EngineeringRepository(session))
            project_id = service.create_project(ProjectCreate(name="Owner", root_path=str(root), capture_enabled=True)).id
            event_id = service.create_event(project_id, EventCreate(title="Event before the upgrade")).id
            service.append_records(project_id, event_id, RecordBatch.model_validate(batch({"root_path": str(root)})))
            service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
            claim = service.claim_next_vector_job(project_id, SPACE, lease_for=LEASE)
            job_id = claim.job_id
        assert not inspect(engine).has_table(cleanup_table.name)
        database.init_db()
        with Session(engine, autoflush=False) as session:
            EngineeringService(EngineeringRepository(session)).delete(project_id, event_id)
    finally:
        engine.dispose()

    reopened = create_engine(database_url)
    configure_sqlite_foreign_keys(reopened)
    try:
        with Session(reopened) as session:
            repository = EngineeringRepository(session)
            target = repository.next_vector_cleanup_task(project_id)
            assert (target.project_id, target.event_id, target.model_key, target.dimensions) == (
                project_id, event_id, SPACE.model_key, SPACE.dimensions,
            )
            assert target.created_at is not None
            assert set(cleanup_table.columns.keys()) == {"project_id", "event_id", "model_key", "dimensions", "created_at"}
            assert repository.get_event(project_id, event_id) is None
            assert repository.get_vector_job(project_id, job_id) is None
    finally:
        reopened.dispose()


@pytest.mark.parametrize("confirmed", [False, True])
def test_target_identifies_persisted_chroma_record_after_delete(client, tmp_path, sessions, index, confirmed):
    owner = project(client, tmp_path)
    episode = sealed_event(client, owner)
    claim = claim_job(sessions, owner["id"])
    if confirmed:
        run_job(sessions, index, claim, FixtureEncoder())
    else:
        index.upsert(*coordinates(claim), [3, 4], source=source_identity(claim))
    assert client.delete(event_url(owner, episode)).status_code == 204

    with sessions() as session:
        target = EngineeringRepository(session).next_vector_cleanup_task(owner["id"])
        target_space = EmbeddingSpace(target.model_key, target.dimensions)
        assert index.matches_input(UUID(target.project_id), target_space, UUID(target.event_id), source_identity(claim))
