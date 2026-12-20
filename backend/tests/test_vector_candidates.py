from unittest.mock import Mock
from uuid import UUID

from app.services.vector_candidates import select_vector_candidates
from tests.test_engineering import append, batch, event, event_url, project, seal
from tests.test_event_vector_job_claims import SPACE
from tests.test_vector_embedding import FixtureEncoder, claim_job, sessions
from tests.test_vector_indexing import coordinates, index, run_job


def test_sqlite_filters_before_ranking_and_discards_release_during_ranking(client, tmp_path, sessions, index, monkeypatch):
    owner = project(client, tmp_path)
    project_id = UUID(owner["id"])

    def archive(seq, values):
        episode = event(client, owner)
        append(client, owner, episode, batch(owner, seq=seq))
        assert seal(client, owner, episode).status_code == 200
        claim = claim_job(sessions, owner["id"])
        run_job(sessions, index, claim, FixtureEncoder(lambda _: values))
        return episode, claim

    released, _ = archive(1, [1, 0])
    active, allowed = archive(2, [0, 1])
    assert client.post(event_url(owner, released) + "/release").status_code == 200
    ready_event = UUID(allowed.event_id)
    query = Mock(wraps=index.query_candidates)
    monkeypatch.setattr(index, "query_candidates", query)

    candidates = select_vector_candidates(sessions, index, project_id, SPACE, [1, 0], limit=1)
    assert [candidate.event_id for candidate in candidates] == [ready_event]
    assert query.call_args.kwargs["allowed_event_ids"] == [ready_event]

    def rank_then_release(*args, **kwargs):
        found = query(*args, **kwargs)
        assert client.post(event_url(owner, active) + "/release").status_code == 200
        return found

    monkeypatch.setattr(index, "query_candidates", rank_then_release)
    assert select_vector_candidates(sessions, index, project_id, SPACE, [1, 0]) == []


def test_selector_rejects_chroma_provenance_mismatch_and_empty_scope(client, tmp_path, sessions, index, monkeypatch):
    owner = project(client, tmp_path)
    other = project(client, tmp_path, "other")
    episode = event(client, owner)
    append(client, owner, episode)
    assert seal(client, owner, episode).status_code == 200
    claim = claim_job(sessions, owner["id"])
    run_job(sessions, index, claim, FixtureEncoder())
    index.upsert(*coordinates(claim), [1, 0])
    assert select_vector_candidates(sessions, index, UUID(owner["id"]), SPACE, [1, 0]) == []

    query = Mock(side_effect=AssertionError("an empty allowlist must not query Chroma"))
    monkeypatch.setattr(index, "query_candidates", query)
    assert select_vector_candidates(sessions, index, UUID(other["id"]), SPACE, [1, 0]) == []
    query.assert_not_called()
