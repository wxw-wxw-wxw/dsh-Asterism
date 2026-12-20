from datetime import timedelta
from hashlib import sha256
import json

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app import database
from app.database import Base, configure_sqlite_foreign_keys
from app.models.event_stream import TurnReceipt
from app.models.event_vector_job import EventVectorJob, EventVectorJobClaim
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, RecordBatch
from app.services.engineering import EngineeringNotFoundError, EngineeringService, EngineeringValidationError
from tests.test_engineering import SUMMARY, append, batch, event, event_url, project, seal
from tests.test_retrieval import close, lookup, turn
from tests.test_turns import root


def jobs(db):
    rows = list(db.scalars(select(EventVectorJob)))
    by_event = {job.event_id: job for job in rows}
    assert len(by_event) == len(rows)
    return by_event


def test_manual_seal_registers_one_body_free_pending_job(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner, "缓存穿透排查")
    append(client, owner, episode)
    assert seal(client, owner, episode, count=2).status_code == 409
    assert jobs(db_session) == {}

    response = seal(client, owner, episode)
    assert response.status_code == 200
    original = jobs(db_session)[episode["id"]]
    assert seal(client, owner, episode).json() == response.json()
    assert jobs(db_session) == {episode["id"]: original}
    assert original.project_id == owner["id"]
    assert original.state == "pending" and original.last_error_code is None
    assert original.model_key is None and original.dimensions is None
    assert original.input_format == "title-summary-v1"
    serialized = json.dumps({"title": episode["title"], "summary": SUMMARY}, sort_keys=True,
                            ensure_ascii=False, separators=(",", ":"))
    assert original.input_sha256 == sha256(serialized.encode("utf-8")).hexdigest()
    assert not {"title", "summary", "embedding", "vector"} & set(EventVectorJob.__table__.columns.keys())

    url = event_url(owner, episode)
    assert client.patch(url, json={"retained": True, "tags": ["manual"]}).status_code == 200
    for action in ("release", "reactivate"):
        assert client.post(f"{url}/{action}").status_code == 200
        assert jobs(db_session) == {episode["id"]: original}
    assert client.delete(url).status_code == 204
    assert jobs(db_session) == {}


def test_dsh_switch_and_manual_close_queue_the_sealed_events_once(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    _, first = turn(client, owner, keywords=["cacheIsolation"])
    assert jobs(db_session) == {}
    payload, second = turn(client, owner, start=3, action="switch", title="Next task")
    assert client.post(root(owner) + "/turns", json=payload).json() == second
    assert set(jobs(db_session)) == {first["event_id"]}
    assert lookup(client, owner, "cacheIsolation", channel="keywords")["events"][0]["event_id"] == first["event_id"]

    assert close(client, owner, second) == close(client, owner, second)
    assert set(jobs(db_session)) == {first["event_id"], second["event_id"]}


def test_vector_status_is_scoped_and_exposes_only_safe_failure_stage(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    episode = event(client, owner)
    url = event_url(owner, episode)
    status_url = url + "/vector-index"
    base = {"project_id": owner["id"], "event_id": episode["id"], "failure_stage": None}
    assert client.get(status_url).json() == {**base, "state": "not_registered"}
    append(client, owner, episode)
    assert seal(client, owner, episode).status_code == 200
    pending = client.get(status_url)
    assert pending.headers["Cache-Control"] == "no-store"
    assert pending.json() == {**base, "state": "pending"}

    job = jobs(db_session)[episode["id"]]
    service = EngineeringService(EngineeringRepository(db_session))
    service.record_vector_job_failure(owner["id"], job.id, stage="chroma_write", code="internal_fixture_timeout")
    db_session.refresh(job)
    before = job.updated_at
    failed = {**base, "state": "failed", "failure_stage": "chroma_write"}
    assert client.get(status_url).json() == failed
    assert db_session.get(EventVectorJob, job.id, populate_existing=True).updated_at == before
    assert client.get(event_url(foreign, episode) + "/vector-index").status_code == 404
    assert client.post(url + "/release").status_code == 200
    assert client.get(status_url).json() == failed
    assert client.delete(url).status_code == 204
    assert client.get(status_url).status_code == 404


def test_vector_status_reports_latest_registration_even_when_an_older_job_is_updated(client, db_session, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    append(client, owner, episode)
    assert seal(client, owner, episode).status_code == 200
    first = jobs(db_session)[episode["id"]]
    db_session.add(EventVectorJob(project_id=first.project_id, event_id=first.event_id, input_sha256=first.input_sha256,
                                  model_key="fixture@2", dimensions=2, state="ready",
                                  created_at=first.created_at + timedelta(microseconds=1)))
    db_session.commit()
    service = EngineeringService(EngineeringRepository(db_session))
    service.record_vector_job_failure(owner["id"], first.id, stage="chroma_verify", code="read_timeout")
    assert client.get(event_url(owner, episode) + "/vector-index").json() == {
        "project_id": owner["id"], "event_id": episode["id"], "state": "ready", "failure_stage": None,
    }


def test_switch_rolls_back_an_already_flushed_job_when_later_archive_write_fails(client, db_session, tmp_path, monkeypatch):
    owner = project(client, tmp_path)
    _, first = turn(client, owner)
    before = client.get(root(owner)).json()
    original_add = EngineeringRepository.add

    def fail_receipt(repository, row):
        if isinstance(row, TurnReceipt) and row.sealed_event_id:
            assert repository.session.scalar(select(EventVectorJob.id).where(
                EventVectorJob.event_id == row.sealed_event_id,
            )) is not None
            raise RuntimeError("forced turn receipt failure")
        original_add(repository, row)

    monkeypatch.setattr(EngineeringRepository, "add", fail_receipt)
    with pytest.raises(RuntimeError, match="forced turn receipt failure"):
        turn(client, owner, start=3, action="switch", title="Never committed")
    assert client.get(root(owner)).json() == before
    assert client.get(event_url(owner, {"id": first["event_id"]})).json()["phase"] == "open"
    assert jobs(db_session) == {}


def test_failure_stage_and_reason_survive_database_reopen(tmp_path):
    database_url = f"sqlite:///{(tmp_path / 'memory.db').as_posix()}"
    engine = create_engine(database_url)
    configure_sqlite_foreign_keys(engine)
    Base.metadata.create_all(engine)
    workspace, foreign_workspace = tmp_path / "project", tmp_path / "foreign"
    workspace.mkdir()
    foreign_workspace.mkdir()

    with Session(engine, autoflush=False, expire_on_commit=False) as db:
        service = EngineeringService(EngineeringRepository(db))
        owner = service.create_project(ProjectCreate(name="Owner", root_path=str(workspace), capture_enabled=True))
        foreign = service.create_project(ProjectCreate(name="Foreign", root_path=str(foreign_workspace)))
        episode = service.create_event(owner.id, EventCreate(title="Event"))
        service.append_records(owner.id, episode.id, RecordBatch.model_validate(batch({"root_path": owner.root_path})))
        service.seal(owner.id, episode.id, EventSeal(summary=SUMMARY, expected_record_count=1))
        job = jobs(db)[episode.id]
        project_id, event_id, job_id = owner.id, episode.id, job.id
        with pytest.raises(EngineeringNotFoundError):
            service.record_vector_job_failure(foreign.id, job_id, stage="embedding", code="timeout")
        with pytest.raises(EngineeringValidationError):
            service.record_vector_job_failure(project_id, job_id, stage="embedding", code="raw provider message")
        assert job.state == "pending"
        service.record_vector_job_failure(project_id, job_id, stage="chroma_write", code="timeout")
    engine.dispose()

    reopened = create_engine(database_url)
    try:
        with Session(reopened) as db:
            saved = EngineeringRepository(db).get_vector_job(project_id, job_id)
            assert saved.event_id == event_id and saved.state == "failed"
            assert (saved.last_error_stage, saved.last_error_code) == ("chroma_write", "timeout")
            assert saved.last_failed_at == saved.updated_at
    finally:
        reopened.dispose()


def test_startup_adds_task_table_without_requeuing_preexisting_sealed_events(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'legacy.db').as_posix()}")
    configure_sqlite_foreign_keys(engine)
    vector_tables = {EventVectorJob.__table__, EventVectorJobClaim.__table__}
    tables = [table for table in Base.metadata.sorted_tables if table not in vector_tables]
    Base.metadata.create_all(engine, tables=tables)
    monkeypatch.setattr(database, "engine", engine)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    try:
        with Session(engine, autoflush=False, expire_on_commit=False) as db:
            service = EngineeringService(EngineeringRepository(db))
            owner = service.create_project(ProjectCreate(name="Owner", root_path=str(workspace), capture_enabled=True))
            episode = service.create_event(owner.id, EventCreate(title="Old event"))
            service.append_records(owner.id, episode.id, RecordBatch.model_validate(batch({"root_path": owner.root_path})))
            # Reproduce an event written before the task table existed.
            episode.phase = "sealed"
            episode.summary = SUMMARY
            episode.sealed_at = episode.updated_at = utc_now()
            db.commit()
            project_id, event_id = owner.id, episode.id

        database.init_db()
        with Session(engine, autoflush=False, expire_on_commit=False) as db:
            service = EngineeringService(EngineeringRepository(db))
            event_row = service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
            assert event_row.phase == "sealed"
            assert jobs(db) == {}
            assert service.vector_index_status(project_id, event_id).state == "not_registered"
    finally:
        engine.dispose()
