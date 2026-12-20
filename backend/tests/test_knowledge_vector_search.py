from datetime import timedelta
from threading import Event
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import database
from app.main import app
from app.models.knowledge import KnowledgeDocument, KnowledgeVectorCleanup, KnowledgeVectorScanSchedule
from app.models.memory import utc_now
from app.repositories.vector_index import ChromaEventIndex, EmbeddingSpace
from app.services.knowledge_vector_cleanup import (cleanup_next, enqueue_knowledge_vector_cleanup, knowledge_vector_scope, reconcile_knowledge_orphans,
                                                  reserve_daily_knowledge_scan)
from app.services.knowledge_vector_search import KnowledgeVectorSearch
from app.services.vector_store import bind_vector_store


class FixtureEncoder:
    def __init__(self, model_key="fixture-v1"):
        self.space = EmbeddingSpace(model_key, 2)
        self.passages = []

    def embed_passage(self, text):
        self.passages.append(text)
        return [1, 0] if "credential" in text else [0, 1]

    def embed_query(self, text):
        assert text == "access removal"
        return [1, 0]


def upload(client, name, content, **params):
    response = client.post("/knowledge/documents", params={"filename": name, **params}, content=content.encode(),
                           headers={"Content-Type": "application/octet-stream"})
    assert response.status_code == 201, response.text
    return response.json()


@pytest.fixture
def store(db_session, tmp_path):
    pytest.importorskip("chromadb")
    index = ChromaEventIndex(tmp_path / "chroma")
    bind_vector_store(db_session, index)
    try:
        yield index
    finally:
        index.close()


@pytest.fixture
def scope(db_session, store):
    return knowledge_vector_scope(db_session, store)


def test_legacy_sqlite_vectors_are_discarded_without_removing_sources(client, db_session, monkeypatch):
    doc = upload(client, "legacy.txt", "Revoke the credential.")
    engine = db_session.get_bind()
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE knowledge_chunk_vectors (embedding BLOB)")
        connection.exec_driver_sql("INSERT INTO knowledge_chunk_vectors VALUES (X'AB')")
    monkeypatch.setattr(database, "engine", engine)
    database.init_db()
    with engine.connect() as connection:
        assert connection.exec_driver_sql("SELECT 1 FROM sqlite_schema WHERE name='knowledge_chunk_vectors'").first() is None
    assert client.get(f"/knowledge/sources/{doc['id']}/1/1").json()["text"] == "Revoke the credential."


def test_document_ranking_prefilters_vectors_and_falls_back_on_pending_or_failed_index(
        client, db_session, monkeypatch, store, scope, tmp_path):
    sid, rid = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    root = f"/knowledge/sessions/{sid}/prompts/{rid}"
    assert client.put(f"/session-library-bindings/{sid}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Document vectors"}).status_code == 200
    assert client.put(root).status_code == 200
    index = KnowledgeVectorSearch(FixtureEncoder(), store, scope)
    monkeypatch.setattr(app.state, "knowledge_vectors", ("indexing", index), raising=False)
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    doc = upload(client, "policy.md", "Revoke the credential.")
    upload(client, "freight.md", "Shipment schedule.")
    route = root + "/documents"
    pending = client.get(route, params={"q": "credential"}).json()
    assert pending["vector_status"] == "indexing" and pending["documents"][0]["filename"] == "policy.md"
    assert index.fill(sessions, Event()) == 2
    result = client.get(route, params={"q": "access removal"}).json()
    assert result["vector_status"] == "ready" and result["documents"][0]["document_id"] == doc["id"]
    filtered = client.get(route, params={"q": "access removal", "required_term": "schedule"}).json()
    assert [d["filename"] for d in filtered["documents"]] == ["freight.md"]
    monkeypatch.setattr(index.encoder, "embed_query", lambda _: 1 / 0)
    failed = client.get(route, params={"q": "credential"}).json()
    assert failed["vector_status"] == "unavailable" and len(failed["documents"]) == 1


def test_vector_lookup_requires_current_complete_index_and_keeps_source_citations(client, db_session, monkeypatch, store, scope):
    assert client.get("/knowledge/vector-status").json() == {"status": "disabled"}
    encoder = FixtureEncoder()
    index = KnowledgeVectorSearch(encoder, store, scope)
    monkeypatch.setattr(app.state, "knowledge_vectors", ("indexing", index), raising=False)
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    stop = Event()
    current = upload(client, "access.md", "Revoke the credential in four hours.")
    other = upload(client, "shipping.md", "Dispatch refrigerated freight.")
    params = {"mode": "vector", "q": "access removal"}

    before = client.get("/knowledge/search", params=params)
    assert before.status_code == 503 and before.json()["detail"] == "knowledge-vector-indexing"
    assert client.get("/knowledge/search", params={"q": "credential"}).json()["matches"][0]["document_id"] == current["id"]
    assert index.fill(sessions, stop) == 2
    assert index.fill(sessions, stop) == 0
    assert client.get("/knowledge/vector-status").json() == {"status": "ready", "indexed_chunks": 2, "current_chunks": 2}
    result = client.get("/knowledge/search", params=params)
    assert result.status_code == 200, result.text
    assert result.json()["retrieval"]["mode"] == "vector"
    first, second = result.json()["matches"]
    assert [first["document_id"], second["document_id"]] == [current["id"], other["id"]]
    assert client.get(f"/knowledge/sources/{current['id']}/1/1").json() == first

    new = upload(client, "access.md", "Revoke the credential in two hours.", document_id=current["id"], expected_version=1)
    assert new["current_version"] == 2
    assert client.get("/knowledge/search", params=params).status_code == 503
    assert index.fill(sessions, stop) == 1
    updated = client.get("/knowledge/search", params=params).json()["matches"][0]
    assert updated["version"] == 2 and "two hours" in updated["text"]
    assert client.get(f"/knowledge/sources/{current['id']}/1/1").json()["is_current"] is False
    assert client.delete(f"/knowledge/documents/{current['id']}", params={"expected_version": 2}).status_code == 204
    assert len(index.index.indexed(index.space)) == 3
    result = client.get("/knowledge/search", params=params).json()
    assert [item["document_id"] for item in result["matches"]] == [other["id"]]
    assert cleanup_next(sessions, store, scope)
    assert cleanup_next(sessions, store, scope)
    assert not cleanup_next(sessions, store, scope)
    assert index.index.indexed(index.space) == {(other["id"], 1, 1)}


def test_vector_lookup_rejects_unbound_prompt_and_old_embedding_space(client, db_session, tmp_path, monkeypatch, store, scope):
    first = KnowledgeVectorSearch(FixtureEncoder(), store, scope)
    monkeypatch.setattr(app.state, "knowledge_vectors", ("indexing", first), raising=False)
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    upload(client, "access.txt", "Remove the credential.")
    assert first.fill(sessions, Event()) == 1
    new = KnowledgeVectorSearch(FixtureEncoder("fixture-v2"), store, scope)
    app.state.knowledge_vectors = ("indexing", new)
    session_id = str(uuid4())
    request_id = "6b6e6f77-6c67" + str(uuid4())[13:]
    assert client.put(f"/session-library-bindings/{session_id}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Vector scope"}).status_code == 200
    route = f"/knowledge/sessions/{session_id}/prompts/{request_id}"
    params = {"mode": "vector", "q": "access removal"}
    assert client.get(route + "/search", params=params).status_code == 404
    assert client.put(route).status_code == 200
    assert client.get(route + "/search", params=params).status_code == 503
    assert new.fill(sessions, Event()) == 1
    result = client.get(route + "/search", params=params)
    assert result.status_code == 200 and len(result.json()["matches"]) == 1
    document = result.json()["matches"][0]["document_id"]
    assert client.delete(f"/knowledge/documents/{document}", params={"expected_version": 1}).status_code == 204
    assert cleanup_next(sessions, store, scope)
    assert not first.index.indexed(first.space) and not new.index.indexed(new.space)


def test_vector_source_scope_prefilters_candidates_and_ignores_unrelated_pending_chunks(
        client, db_session, tmp_path, monkeypatch, store, scope):
    encoder = FixtureEncoder()
    index = KnowledgeVectorSearch(encoder, store, scope)
    monkeypatch.setattr(app.state, "knowledge_vectors", ("indexing", index), raising=False)
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    for number in range(4):
        upload(client, f"stronger-{number}.txt", "Remove the credential.", source_product="postgresql", source_release="16")
    target = upload(client, "target.txt", "Rotate the access pass.", source_product="postgresql", source_release="17")
    assert index.fill(sessions, Event()) == 5
    personal = upload(client, "personal.txt", "Remove the credential from my personal account.")
    assert client.get("/knowledge/vector-status").json()["status"] == "indexing"

    session_id, request_id = uuid4(), "6b6e6f77-6c67" + str(uuid4())[13:]
    access = f"/knowledge/sessions/{session_id}/prompts/{request_id}"
    scoped = {"q": "access removal", "mode": "vector", "source_product": "postgresql", "source_release": "17"}
    assert client.get(access + "/search", params=scoped).status_code == 404
    assert client.put(f"/session-library-bindings/{session_id}", json={"workspace_root": str(tmp_path),
                      "new_library_name": "Vector release scope"}).status_code == 200
    assert client.put(access).status_code == 200
    reply = client.get(access + "/search", params=scoped)
    assert reply.status_code == 200, reply.text
    result = reply.json()
    assert result["retrieval"] == {"mode": "vector"} and result["source_scope"]["status"] == "present"
    assert [(hit["document_id"], hit["source_release"]) for hit in result["matches"]] == [(target["id"], "17")]
    assert index.fill(sessions, Event()) == 1
    broad = client.get("/knowledge/search", params={"q": "access removal", "mode": "vector"}).json()
    assert any(hit["document_id"] == personal["id"] and "source_release" not in hit for hit in broad["matches"])

    upload(client, "target.txt", "Rotate the credential with updated instructions.", document_id=target["id"],
           expected_version=1, source_product="postgresql", source_release="18")

    def unexpected_embedding(_query):
        pytest.fail("A missing or unindexed release should not submit an embedding query")

    monkeypatch.setattr(encoder, "embed_query", unexpected_embedding)
    missing = client.get(access + "/search", params=scoped)
    assert missing.status_code == 200 and missing.json()["matches"] == []
    assert missing.json()["source_scope"]["status"] == "missing"
    pending = client.get(access + "/search", params={**scoped, "source_release": "18"})
    assert pending.status_code == 503 and pending.json()["detail"] == "knowledge-vector-indexing"
    assert index.fill(sessions, Event()) == 1

    def delete_during_embedding(_query):
        with sessions.begin() as write:
            write.delete(write.get(KnowledgeDocument, target["id"]))
        return [1, 0]

    monkeypatch.setattr(encoder, "embed_query", delete_during_embedding)
    vanished = client.get(access + "/search", params={**scoped, "source_release": "18"}).json()
    assert vanished["matches"] == [] and vanished["source_scope"]["status"] == "missing"


def test_daily_chroma_scan_queues_only_orphan_ids_and_leaves_engineering_alone(client, db_session, store, scope):
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    doc = upload(client, "access.txt", "Remove the credential.")
    space = FixtureEncoder().space
    current, old, vanished = (doc["id"], 1, 1), (doc["id"], 1, 99), (str(uuid4()), 1, 1)
    vectors = store.knowledge_chunks(scope)
    other = store.knowledge_chunks(uuid4())
    other.upsert(space, [(vanished, [1, 0])])
    vectors.upsert(space, [(key, [1, 0]) for key in (current, old, vanished)])
    project, event = uuid4(), uuid4()
    store.upsert(project, space, event, [1, 0])
    assert 0 < reserve_daily_knowledge_scan(sessions, store) <= 86400
    with sessions.begin() as session:
        session.get(KnowledgeVectorScanSchedule, 1).next_scan_at = utc_now() - timedelta(seconds=1)
    assert reserve_daily_knowledge_scan(sessions, store) == 0
    assert 0 < reserve_daily_knowledge_scan(sessions, store) <= 86400
    assert reconcile_knowledge_orphans(sessions, store, scope) == 2
    assert vectors.indexed(space) == {current, old, vanished}
    # A target independently queued in error is rechecked before touching Chroma.
    with sessions.begin() as session:
        enqueue_knowledge_vector_cleanup(session, current)
    assert all(cleanup_next(sessions, store, scope) for _ in range(3))
    assert not cleanup_next(sessions, store, scope)
    assert vectors.indexed(space) == {current}
    assert store.contains(project, space, event)
    assert other.indexed(space) == {vanished}


def test_precise_cleanup_retries_after_failure_and_new_worker_resumes(client, db_session, store, scope, monkeypatch):
    sessions = sessionmaker(bind=db_session.get_bind(), expire_on_commit=False, autoflush=False)
    doc = upload(client, "access.txt", "Remove the credential.")
    space = FixtureEncoder().space
    key = doc["id"], 1, 1
    vectors = store.knowledge_chunks(scope)
    vectors.upsert(space, [(key, [1, 0])])
    assert client.delete(f"/knowledge/documents/{doc['id']}", params={"expected_version": 1}).status_code == 204
    task = doc["id"], 1, 0

    def fail(_self, _key):
        raise OSError("private provider error")

    with monkeypatch.context() as patch:
        patch.setattr(type(vectors), "delete", fail)
        assert cleanup_next(sessions, store, scope)
        assert not cleanup_next(sessions, store, scope)
    with sessions.begin() as session:
        row = session.get(KnowledgeVectorCleanup, task)
        assert row.last_error == "OSError"
        row.next_attempt_at = utc_now() - timedelta(seconds=1)
    assert key in vectors.indexed(space)
    assert cleanup_next(sessions, store, scope)
    assert key not in vectors.indexed(space)
    assert not cleanup_next(sessions, store, scope)


def test_cleanup_queue_and_scope_survive_reopening_both_stores(tmp_path):
    pytest.importorskip("chromadb")
    database_url = "sqlite:///" + (tmp_path / "knowledge.db").as_posix()
    directory = tmp_path / "chroma"
    space = FixtureEncoder().space
    key = (str(uuid4()), 1, 1)
    engine = create_engine(database_url)
    database.Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    store = ChromaEventIndex(directory)
    try:
        with sessions() as session:
            bind_vector_store(session, store)
            scope = knowledge_vector_scope(session, store)
        store.knowledge_chunks(scope).upsert(space, [(key, [1, 0])])
        with sessions.begin() as session:
            enqueue_knowledge_vector_cleanup(session, (*key[:2], 0))
    finally:
        store.close()
        engine.dispose()

    engine = create_engine(database_url)
    sessions = sessionmaker(bind=engine)
    store = ChromaEventIndex(directory)
    try:
        with sessions() as session:
            assert knowledge_vector_scope(session, store, create=False) == scope
        assert store.knowledge_chunks(scope).indexed(space) == {key}
        assert cleanup_next(sessions, store, scope)
        assert store.knowledge_chunks(scope).indexed(space) == set()
        assert not cleanup_next(sessions, store, scope)
    finally:
        store.close()
        engine.dispose()
