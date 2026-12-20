"""Exercise the formal migration and library directory on isolated SQLite files."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import sqlite3
from threading import Barrier

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import URL, create_engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app import database
from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.main import app
from tests.test_engineering import project
from tests.test_retrieval import close, lookup, turn


def file_engine(path):
    engine = create_engine(URL.create("sqlite", database=str(path)), connect_args={"check_same_thread": False})
    configure_sqlite_foreign_keys(engine)
    return engine


@contextmanager
def database_client(engine):
    def session():
        with Session(engine) as db:
            yield db

    app.dependency_overrides[get_db] = session
    client = TestClient(app)
    try:
        yield client
    finally:
        client.close()
        app.dependency_overrides.pop(get_db)


def seed_legacy_store(path, workspace):
    engine = file_engine(path)
    try:
        Base.metadata.create_all(engine)
        with database_client(engine) as client:
            owner = project(client, workspace)
            _, receipt = turn(client, owner, keywords=["CUE-17"], aliases=["缓存边界"], text="CUE-17 in old source")
            close(client, owner, receipt)
            before = lookup(client, owner, "CUE-17")
            match = before["events"][0]["matches"][0]
            records = client.get(match["records_path"]).json()
            metadata = client.get(match["metadata_path"], params={"q": "CUE-17"}).json()
    finally:
        engine.dispose()
    # Restore the exact version-0 project schema after seeding a representative old archive through the API.
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE projects_legacy (
            id VARCHAR(36) NOT NULL PRIMARY KEY, name VARCHAR(255) NOT NULL, root_path TEXT NOT NULL UNIQUE,
            capture_enabled BOOLEAN NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL
        )""")
        db.execute("INSERT INTO projects_legacy SELECT id, name, root_path, capture_enabled, created_at, updated_at FROM projects")
        db.execute("DROP TABLE projects")
        db.execute("ALTER TABLE projects_legacy RENAME TO projects")
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    return owner, before, match, records, metadata


def test_formal_migration_preserves_old_project_search_source_urls_and_catalog(tmp_path, monkeypatch):
    original, candidate = tmp_path / "original.db", tmp_path / "candidate.db"
    owner, before, match, records, metadata = seed_legacy_store(original, tmp_path)
    with closing(sqlite3.connect(original.as_uri() + "?mode=ro", uri=True)) as source, \
            closing(sqlite3.connect(candidate)) as copy:
        source.backup(copy)

    engine = file_engine(candidate)
    monkeypatch.setattr(database, "engine", engine)
    try:
        database.init_db()
        with engine.connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
            assert conn.exec_driver_sql("PRAGMA user_version").scalar_one() == 2
            chat_id = conn.exec_driver_sql("SELECT id FROM projects WHERE library_kind='chat'").scalar_one()
        engine.dispose()
        database.init_db()
        with closing(sqlite3.connect(original.as_uri() + "?mode=ro", uri=True)) as source, \
                closing(sqlite3.connect(candidate)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
            assert db.execute("SELECT id FROM projects WHERE library_kind='chat'").fetchall() == [(chat_id,)]
            tables = source.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name <> 'projects'")
            for (table,) in tables:
                query = f'SELECT * FROM "{table}" ORDER BY rowid'
                assert db.execute(query).fetchall() == source.execute(query).fetchall(), table
        with database_client(engine) as client:
            assert client.get("/projects").json() == [owner]
            assert client.get(f"/projects/{owner['id']}").json() == owner
            assert lookup(client, owner, "CUE-17") == before
            assert client.get(match["records_path"]).json() == records
            assert client.get(match["metadata_path"], params={"q": "CUE-17"}).json() == metadata
            by_kind = {row["kind"]: row for row in client.get("/libraries").json()}
            assert by_kind["project"]["id"] == owner["id"]
            assert by_kind["chat"]["id"] == chat_id
            assert client.get(f"/projects/{chat_id}").status_code == 404
            assert client.get(match["records_path"].replace(owner["id"], chat_id, 1)).status_code == 404
    finally:
        engine.dispose()


def test_version_one_upgrade_keeps_knowledge_citation_and_body(tmp_path, monkeypatch):
    engine = file_engine(tmp_path / "old-knowledge.db")
    monkeypatch.setattr(database, "engine", engine)
    try:
        Base.metadata.create_all(engine)
        with database_client(engine) as client:
            original = client.post("/knowledge/documents?filename=manual.txt", content=b"Archived citation body.",
                                   headers={"Content-Type": "application/octet-stream"}).json()
            source = f"/knowledge/sources/{original['id']}/1/1"
            original_citation = client.get(source).json()
        with engine.begin() as connection:
            connection.exec_driver_sql("ALTER TABLE knowledge_versions DROP COLUMN source_product")
            connection.exec_driver_sql("ALTER TABLE knowledge_versions DROP COLUMN source_release")
            connection.exec_driver_sql("PRAGMA user_version=1")
        database.init_db()
        database.init_db()
        with engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA user_version").scalar_one() == 2
            assert connection.exec_driver_sql("SELECT source_product, source_release FROM knowledge_versions").one() == (None, None)
        with database_client(engine) as client:
            assert client.get(source).json() == original_citation
    finally:
        engine.dispose()


def test_catalog_creates_unbound_project_and_custom_libraries_and_seeds_chat_once(tmp_path, monkeypatch):
    engine = file_engine(tmp_path / "fresh.db")
    monkeypatch.setattr(database, "engine", engine)
    try:
        barrier = Barrier(2)

        def start():
            barrier.wait(timeout=5)
            database.init_db()

        with ThreadPoolExecutor(max_workers=2) as workers:
            futures = [workers.submit(start) for _ in range(2)]
            for future in futures:
                future.result(timeout=10)
        with database_client(engine) as client:
            chat, = client.get("/libraries").json()
            assert chat["kind"] == "chat" and chat["root_path"] is None and chat["capture_enabled"] is False
            for kind in ("project", "custom"):
                response = client.post("/libraries", json={"name": "  Notes  ", "kind": kind})
                assert response.status_code == 201
                library = response.json()
                assert (library["name"], library["kind"], library["root_path"], library["capture_enabled"]) == ("Notes", kind, None, False)
                assert client.get(f"/libraries/{library['id']}").json() == library
                assert client.patch(f"/projects/{library['id']}", json={"capture_enabled": True}).status_code == 404
                assert client.get(f"/projects/{library['id']}/search", params={"q": "example"}).status_code == 404
            for payload in ({"name": "Other Chat", "kind": "chat"}, {"name": "  "}, {"name": "Folder", "root_path": str(tmp_path)}):
                assert client.post("/libraries", json=payload).status_code == 422
            assert client.get("/projects").json() == []
        database.init_db()
        with database_client(engine) as client:
            rows = client.get("/libraries").json()
            assert [row for row in rows if row["kind"] == "chat"] == [chat]
            assert {row["kind"] for row in rows} == {"chat", "project", "custom"}
    finally:
        engine.dispose()


def test_failed_migration_rolls_back_schema_records_and_version(tmp_path, monkeypatch):
    path = tmp_path / "rollback.db"
    seed_legacy_store(path, tmp_path)
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE INDEX uq_projects_single_chat ON engineering_events(title)")
        before = list(db.iterdump())
    engine = file_engine(path)
    monkeypatch.setattr(database, "engine", engine)
    try:
        with pytest.raises(OperationalError, match="already exists"):
            database.init_db()
        with engine.connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
            assert conn.exec_driver_sql("PRAGMA user_version").scalar_one() == 0
            assert not conn.exec_driver_sql("PRAGMA foreign_key_check").all()
        with closing(sqlite3.connect(path)) as db:
            assert list(db.iterdump()) == before
    finally:
        engine.dispose()
