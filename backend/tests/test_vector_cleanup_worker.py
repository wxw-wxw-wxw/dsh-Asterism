from threading import Event, enumerate as running_threads
from time import monotonic, sleep
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import main
from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.models.event_vector_job import EventVectorCleanupTask
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.schemas.engineering import EventCreate, EventSeal, ProjectCreate, RecordBatch
from app.services import vector_cleanup_worker
from app.services.engineering import EngineeringService
from app.services.vector_cleanup_worker import run_vector_cleanup
from app.services.vector_store import bind_vector_store
from tests.test_engineering import SUMMARY, append, batch, event, event_url, seal
from tests.test_event_vector_job_claims import LEASE, SPACE
from tests.test_vector_embedding import claim_job, sessions
from tests.test_vector_indexing import coordinates


@pytest.fixture
def file_sessions(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'memory.db').as_posix()}")
    configure_sqlite_foreign_keys(engine)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False)

    def override_get_db():
        with factory() as session:
            yield session

    monkeypatch.setattr(main, "init_db", lambda: Base.metadata.create_all(engine))
    monkeypatch.setattr(main, "SessionLocal", factory)
    monkeypatch.setitem(main.app.dependency_overrides, get_db, override_get_db)
    try:
        yield factory
    finally:
        engine.dispose()


def test_worker_retries_failed_project_on_later_pass_and_continues_other_projects(sessions, monkeypatch):
    first, second = (str(UUID(int=number)) for number in (1, 2))
    index = Mock(spec=ChromaEventIndex)
    index.store_id.return_value = uuid4()
    index.contains.side_effect = [RuntimeError("temporary unreadable index"), False, False]
    with sessions() as session:
        bind_vector_store(session, index)
    with sessions.begin() as session:
        session.add_all(EventVectorCleanupTask(project_id=project, event_id=str(uuid4()), model_key=SPACE.model_key,
                                               dimensions=SPACE.dimensions) for project in (first, second))

    stop = Event()
    remaining_per_pass = []

    def between_passes(seconds):
        assert seconds == vector_cleanup_worker.POLL_SECONDS
        with sessions() as session:
            remaining = EngineeringRepository(session).projects_with_vector_cleanup()
        remaining_per_pass.append(remaining)
        if len(remaining_per_pass) == 2:
            stop.set()

    monkeypatch.setattr(stop, "wait", between_passes)
    run_vector_cleanup(sessions, index, stop)

    assert remaining_per_pass == [[first], []]
    assert [str(call.args[0]) for call in index.delete.call_args_list] == [first, second, first]


@pytest.mark.parametrize(("mode", "status_code"), [("disabled", 200), ("unconfirmed", 503), ("mismatch", 503)])
def test_startup_skips_worker_without_valid_pairing(file_sessions, tmp_path, monkeypatch, mode, status_code):
    current = Mock(spec=ChromaEventIndex)
    current.store_id.return_value = uuid4()
    if mode == "mismatch":
        original = Mock(spec=ChromaEventIndex)
        original.store_id.return_value = uuid4()
        with file_sessions() as session:
            bind_vector_store(session, original)
    project_id = str(uuid4())
    with file_sessions.begin() as session:
        session.add(EventVectorCleanupTask(project_id=project_id, event_id=str(uuid4()), model_key=SPACE.model_key,
                                           dimensions=SPACE.dimensions))
    monkeypatch.setattr(main, "chroma_directory", lambda: None if mode == "disabled" else tmp_path / "chroma")
    monkeypatch.setattr(main, "ChromaEventIndex", Mock(return_value=current))
    thread = Mock()
    monkeypatch.setattr(main, "Thread", thread)

    with TestClient(main.app) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/health/vector-index").status_code == status_code
    thread.assert_not_called()
    current.delete.assert_not_called()
    with file_sessions() as session:
        assert EngineeringRepository(session).next_vector_cleanup_task(project_id) is not None


def wait_for_cleanup(sessions, project_id):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        with sessions() as session:
            if EngineeringRepository(session).next_vector_cleanup_task(project_id) is None:
                return
        sleep(0.02)
    pytest.fail("The background cleanup did not acknowledge the queued task.")


def test_real_startup_recovers_backlog_and_cleans_new_api_deletions(file_sessions, tmp_path, monkeypatch):
    pytest.importorskip("chromadb")
    directory = tmp_path / "chroma"
    index = ChromaEventIndex(directory)
    root = tmp_path / "project"
    root.mkdir()
    with file_sessions() as session:
        bind_vector_store(session, index)
        service = EngineeringService(EngineeringRepository(session))
        project_id = service.create_project(ProjectCreate(name="Owner", root_path=str(root), capture_enabled=True)).id
        owner = {"id": project_id, "root_path": str(root)}
        event_id = service.create_event(project_id, EventCreate(title="Archived before startup")).id
        service.append_records(project_id, event_id, RecordBatch.model_validate(batch(owner)))
        service.seal(project_id, event_id, EventSeal(summary=SUMMARY, expected_record_count=1))
        backlog = service.claim_next_vector_job(project_id, SPACE, lease_for=LEASE)
        index.upsert(*coordinates(backlog), [1, 0])
        service.delete(project_id, event_id)

    assert index.contains(*coordinates(backlog))
    monkeypatch.setattr(main, "chroma_directory", lambda: directory)
    monkeypatch.setattr(vector_cleanup_worker, "POLL_SECONDS", 0.02)
    with TestClient(main.app) as client:
        assert client.get("/health/vector-index").json() == {"status": "ready"}
        worker = next(thread for thread in running_threads() if thread.name == "memoryhub-vector-cleanup")
        wait_for_cleanup(file_sessions, project_id)
        assert not index.contains(*coordinates(backlog))

        episode = event(client, owner, title="Archived while running")
        append(client, owner, episode, batch(owner, seq=1))
        assert seal(client, owner, episode).status_code == 200
        active = claim_job(file_sessions, project_id)
        index.upsert(*coordinates(active), [0, 1])
        assert client.delete(event_url(owner, episode)).status_code == 204
        wait_for_cleanup(file_sessions, project_id)
        assert not index.contains(*coordinates(active))
    assert not worker.is_alive()
