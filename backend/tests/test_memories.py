from fastapi.testclient import TestClient


MEMORY_PAYLOAD = {
    "type": "project",
    "title": "MemoryHub architecture baseline",
    "content": "Keep the Local Core simple and user-governed.",
    "scope_type": "project",
    "scope_id": "memoryhub",
    "priority": 10,
    "source": "manual",
}


def create_memory(client: TestClient) -> dict[str, object]:
    response = client.post("/memories", json=MEMORY_PAYLOAD)
    assert response.status_code == 201
    return response.json()


def test_create_memory(client: TestClient) -> None:
    memory = create_memory(client)

    assert memory["id"] > 0
    assert memory["status"] == "active"
    assert memory["version"] == 1


def test_list_and_get_memory(client: TestClient) -> None:
    created = create_memory(client)

    list_response = client.get(
        "/memories",
        params={"type": "project", "status": "active", "scope_id": "memoryhub"},
    )
    get_response = client.get(f"/memories/{created['id']}")

    assert list_response.status_code == 200
    assert [item["id"] for item in list_response.json()] == [created["id"]]
    assert get_response.status_code == 200
    assert get_response.json()["title"] == MEMORY_PAYLOAD["title"]


def test_release_memory(client: TestClient) -> None:
    created = create_memory(client)

    response = client.post(f"/memories/{created['id']}/release")

    assert response.status_code == 200
    assert response.json()["status"] == "released"
    assert response.json()["released_at"] is not None
    assert response.json()["version"] == 2


def test_reactivate_memory(client: TestClient) -> None:
    created = create_memory(client)
    client.post(f"/memories/{created['id']}/release")

    response = client.post(f"/memories/{created['id']}/reactivate")

    assert response.status_code == 200
    assert response.json()["status"] == "active"
    assert response.json()["released_at"] is None
    assert response.json()["version"] == 3


def test_delete_memory(client: TestClient) -> None:
    created = create_memory(client)

    delete_response = client.delete(f"/memories/{created['id']}")
    get_response = client.get(f"/memories/{created['id']}")

    assert delete_response.status_code == 204
    assert get_response.status_code == 404
