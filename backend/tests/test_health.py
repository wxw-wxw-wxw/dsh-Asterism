from fastapi.testclient import TestClient

from app import main
from app.main import app


def test_app_can_be_imported() -> None:
    assert app is not None


def test_health_check(client: TestClient) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_vector_index_is_disabled_without_configuration(monkeypatch) -> None:
    monkeypatch.delenv("MEMORYHUB_CHROMA_PATH", raising=False)
    monkeypatch.setattr(main, "init_db", lambda: None)
    with TestClient(app) as client:
        response = client.get("/health/vector-index")
        assert response.status_code == 200
        assert response.json() == {"status": "disabled"}
        assert client.get("/health").json() == {"status": "ok"}


def test_vector_health_reports_an_unavailable_index_without_exposing_its_details(client, monkeypatch) -> None:
    class UnavailableIndex:
        def check_ready(self):
            raise RuntimeError("private-index-path")

    monkeypatch.setattr(app.state, "vector_index", UnavailableIndex(), raising=False)
    response = client.get("/health/vector-index")
    assert response.status_code == 503
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"status": "unavailable"}
    assert client.get("/health").json() == {"status": "ok"}
