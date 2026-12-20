from tests.test_engineering import append, batch, event, event_url, project, seal


def test_source_pages_keep_scope_and_preserve_released_dialogue(client, tmp_path):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")
    episode = event(client, owner)
    payload = batch(owner, seq=0)
    payload["events"] = [batch(owner, seq=index, kind="runtime-context", text_value="INTERNAL")["events"][0]
                         for index in range(12)]
    payload["events"].extend([
        batch(owner, seq=12, text_value="用户原文")["events"][0],
        {"type": "assistant/message", "seq": 13, "time": 1700000000013,
         "data": {"message": {"content": [{"type": "reasoning", "text": "INTERNAL"},
                                          {"type": "text", "text": "助手原文"}]},
                  "stream": ["INTERNAL"]}},
        {"type": "tool/call", "seq": 14, "time": 1700000000014,
         "data": {"name": "read_file", "arguments": '{"path":"test.py"}'}},
    ])
    append(client, owner, episode, payload)
    assert seal(client, owner, episode, count=15).status_code == 200
    assert client.post(event_url(owner, episode) + "/release").status_code == 200

    url = event_url(owner, episode) + "/source-page"
    response = client.get(url)
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"project_id": owner["id"], "event_id": episode["id"],
                               "records": [], "next": {"record_offset": 12, "text_offset": 0}}
    second = client.get(url, params=response.json()["next"]).json()
    assert second["next"] is None
    assert [(row["event_seq"], row["text"]) for row in second["records"]] == [
        (12, "用户原文"), (13, "助手原文"), (14, 'read_file\n{"path":"test.py"}'),
    ]
    assert all(row["session_id"] == "session-fixture" for row in second["records"])
    assert "INTERNAL" not in str(second)
    assert client.get(event_url(foreign, episode) + "/source-page").status_code == 404
    assert client.delete(event_url(owner, episode)).status_code == 204
    assert client.get(url).status_code == 404


def test_long_original_can_be_reconstructed_across_pages_by_code_point(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner)
    original = "  " + "😀" * 6000 + "\n末尾  "
    append(client, owner, episode, batch(owner, seq=2, text_value=original))
    append(client, owner, episode, batch(owner, seq=3, text_value="下一条"))
    url = event_url(owner, episode) + "/source-page"
    first = client.get(url).json()
    assert first["next"] == {"record_offset": 0, "text_offset": 6000}
    second = client.get(url, params=first["next"]).json()
    assert first["records"][0]["text"] + second["records"][0]["text"] == original
    assert second["records"][0]["text_offset"] == 6000
    assert second["records"][0]["total_chars"] == len(original)
    assert second["records"][1]["text"] == "下一条"
    assert second["next"] is None
    for params in [{"text_offset": len(original)}, {"record_offset": 10, "text_offset": 1}, {"record_offset": -1}]:
        assert client.get(url, params=params).status_code == 422
