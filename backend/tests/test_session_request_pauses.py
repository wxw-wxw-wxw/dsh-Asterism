from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.main import app
from app.models.context_operation import SessionRequestPause
from app.repositories.engineering import EngineeringRepository
from app.services.context_operations import OperationService
from app.services.engineering import EngineeringConflictError, EngineeringService
from tests.test_context_operations import planning, proposal, save, url
from tests.test_engineering import project


def pause_url(owner, operation):
    return url(owner, operation["id"]) + "/request-pause"


def gate(client, owner, session="session-a"):
    return client.get(url(owner, "request-gate"), params={"session_id": session})


def test_freezing_evidence_does_not_pause_and_lookup_is_exact_and_uncached(client, tmp_path):
    owner = project(client, tmp_path)
    operation = save(client, owner, proposal(planning(client, owner)))
    missing = gate(client, owner)
    assert missing.json() == {"project_id": owner["id"], "session_id": "session-a", "pause": None}
    assert missing.headers["cache-control"] == "no-store"
    response = client.put(pause_url(owner, operation))
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    hold = response.json()
    assert set(hold) == {"project_id", "session_id", "operation_id", "reason_code", "created_at"}
    assert hold["operation_id"] == operation["id"]
    assert hold["reason_code"] == "replacement_unresolved"
    assert gate(client, owner).json()["pause"] == hold
    assert gate(client, owner, "session-a ").json()["pause"] is None
    assert gate(client, owner, "session-A").json()["pause"] is None
    assert gate(client, owner, "").status_code == 422
    assert gate(client, owner, "a" * 256).status_code == 422
    assert client.get(url(owner, operation["id"])).json() == operation
    assert client.get(url(owner, operation["id"]) + "/evidence").json()["executable"] is False
    assert client.delete(pause_url(owner, operation)).status_code == 405


def test_retry_same_operation_cannot_displace_an_existing_pause(client, tmp_path):
    owner = project(client, tmp_path)
    plan = planning(client, owner)
    first = save(client, owner, proposal(plan))
    other = save(client, owner, proposal(plan))
    route = pause_url(owner, first)
    original = client.put(route).json()
    assert client.put(route).json() == original
    assert client.put(pause_url(owner, other)).status_code == 409
    assert gate(client, owner).json()["pause"] == original


def test_scope_isolation_for_reads_and_writes(client, tmp_path, db_session):
    owner = project(client, tmp_path, "first")
    other = project(client, tmp_path, "second")
    op = save(client, owner, proposal(planning(client, owner)))
    db_session.add(SessionRequestPause(project_id=other["id"], session_id="session-a", operation_id=op["id"]))
    with pytest.raises(IntegrityError, match="FOREIGN KEY"):
        db_session.commit()
    db_session.rollback()
    assert client.put(pause_url(owner, op)).status_code == 200
    assert gate(client, other).json()["pause"] is None
    assert gate(client, {"id": str(uuid4())}).status_code == 404
    assert client.put(pause_url(other, op)).status_code == 404
    second = save(client, other, proposal(planning(client, other)))
    assert client.put(pause_url(other, second)).status_code == 200
    assert gate(client, owner).json()["pause"]["operation_id"] == op["id"]


@pytest.mark.parametrize("change", ["release", "disable"])
def test_existing_pause_survives_qualification_changes_but_new_pause_is_blocked(client, tmp_path, change):
    owner = project(client, tmp_path)
    a = planning(client, owner)
    first = save(client, owner, proposal(a))
    b = planning(client, owner, session="session-b", marker="SECRET_B")
    second = save(client, owner, proposal(b, [first["id"]]))
    original = client.put(pause_url(owner, first)).json()
    if change == "release":
        source = a["archive"]["events"][1]["id"]
        assert client.post(f"/projects/{owner['id']}/events/{source}/release").status_code == 200
    else:
        assert client.patch(f"/projects/{owner['id']}", json={"capture_enabled": False}).status_code == 200
    assert gate(client, owner).json()["pause"] == original
    assert client.put(pause_url(owner, first)).json() == original
    assert client.put(pause_url(owner, second)).status_code == 409
    assert gate(client, owner, "session-b").json()["pause"] is None


def test_delete_purges_direct_and_transitive_evidence_without_clearing_pause(client, tmp_path):
    owner = project(client, tmp_path)
    a = planning(client, owner)
    first = save(client, owner, proposal(a))
    b = planning(client, owner, session="session-b", marker="SECRET_B")
    second = save(client, owner, proposal(b, [first["id"]]))
    alternate = save(client, owner, proposal(b, [first["id"]]))
    original = client.put(pause_url(owner, second)).json()
    source = a["archive"]["events"][1]["id"]
    assert client.delete(f"/projects/{owner['id']}/events/{source}").status_code == 204
    for op in [first, second, alternate]:
        assert client.get(url(owner, op["id"]) + "/evidence").status_code == 410
    assert gate(client, owner, "session-b").json()["pause"] == original
    assert client.put(pause_url(owner, second)).json() == original
    assert client.put(pause_url(owner, alternate)).status_code == 409
    assert client.put(pause_url(owner, first)).status_code == 410
    assert gate(client, owner).json()["pause"] is None


def test_failed_commit_rolls_back_pause_and_retry_can_store_it(client, tmp_path, db_session, monkeypatch):
    owner = project(client, tmp_path)
    op = save(client, owner, proposal(planning(client, owner)))

    def fail_commit():
        raise RuntimeError("SYNTHETIC_PAUSE_COMMIT_FAILURE")

    with monkeypatch.context() as scope:
        scope.setattr(db_session, "commit", fail_commit)
        with pytest.raises(RuntimeError, match="SYNTHETIC_PAUSE_COMMIT_FAILURE"):
            client.put(pause_url(owner, op))
    assert gate(client, owner).json()["pause"] is None
    assert client.put(pause_url(owner, op)).status_code == 200
    assert gate(client, owner).json()["pause"]["operation_id"] == op["id"]


@contextmanager
def disk_client(path, *, create_pause_table=True):
    engine = create_engine("sqlite:///" + path.as_posix(), connect_args={"check_same_thread": False})
    configure_sqlite_foreign_keys(engine)
    tables = [table for table in Base.metadata.sorted_tables
              if create_pause_table or table.name not in {
                  "session_request_pauses", "operation_application_intents", "operation_resolutions", "operation_recovery_attempts",
              }]
    Base.metadata.create_all(engine, tables=tables)

    def sessions():
        with Session(engine, autoflush=False, expire_on_commit=False) as db:
            yield db

    app.dependency_overrides[get_db] = sessions
    client = TestClient(app, raise_server_exceptions=False)
    try:
        yield client, engine
    finally:
        client.close()
        app.dependency_overrides.pop(get_db)
        engine.dispose()


def test_additive_upgrade_and_pause_survive_a_closed_database_and_new_api_client(tmp_path):
    path = tmp_path / "existing.db"
    with disk_client(path, create_pause_table=False) as (client, engine):
        owner = project(client, tmp_path)
        op = save(client, owner, proposal(planning(client, owner)))
        assert not inspect(engine).has_table("session_request_pauses")
        # An unavailable store must never look like a successful absence check.
        assert gate(client, owner).status_code == 500
    with disk_client(path) as (client, engine):
        assert inspect(engine).has_table("session_request_pauses")
        assert gate(client, owner).json()["pause"] is None
        assert client.get(url(owner, op["id"])).json() == op
        response = client.put(pause_url(owner, op))
        assert response.status_code == 200
        original = response.json()
    with disk_client(path) as (client, _):
        assert gate(client, owner).json()["pause"] == original
        assert client.put(pause_url(owner, op)).json() == original
        assert client.get(url(owner, op["id"])).json() == op


def test_two_sqlite_connections_cannot_both_claim_the_same_session(tmp_path):
    with disk_client(tmp_path / "concurrent.db") as (client, engine):
        owner = project(client, tmp_path)
        plan = planning(client, owner)
        operations = [save(client, owner, proposal(plan)) for _ in range(2)]
        ready = Barrier(2, timeout=5)

        def claim(op):
            with Session(engine, autoflush=False, expire_on_commit=False) as db:
                service = OperationService(EngineeringService(EngineeringRepository(db)))
                ready.wait()
                try:
                    return service.arm_request_pause(owner["id"], op["id"]).operation_id
                except EngineeringConflictError:
                    return None

        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(claim, operations))
        winners = [result for result in results if result is not None]
        assert len(winners) == 1
        assert gate(client, owner).json()["pause"]["operation_id"] == winners[0]
