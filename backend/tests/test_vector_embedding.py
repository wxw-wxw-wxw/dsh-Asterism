import os
from dataclasses import replace
from math import hypot
from pathlib import Path

import pytest
from sqlalchemy.orm import sessionmaker

from app.models.engineering import EngineeringEvent
from app.models.event_vector_job import EventVectorJob, EventVectorJobClaim
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import EmbeddingSpace
from app.schemas.engineering import render_event_vector_input
from app.services import engineering
from app.services.engineering import EngineeringConflictError, EngineeringService
from app.services.vector_embedding import FastEmbedEncoder, VectorEmbeddingError, VectorJobEmbeddingExecutor
from tests.test_engineering import SUMMARY, append, batch, event, event_url, project, seal
from tests.test_event_vector_job_claims import LEASE, SPACE, START


class FixtureEncoder:
    def __init__(self, embed=lambda _: [3.0, 4.0], *, space=SPACE):
        self.space = space
        self.inputs = []
        self.embed = embed

    def embed_passage(self, text):
        self.inputs.append(text)
        return self.embed(text)


@pytest.fixture
def archived_event(client, tmp_path):
    owner = project(client, tmp_path)
    episode = event(client, owner, title="排查缓存穿透")
    append(client, owner, episode, batch(owner, text_value="RAW_SOURCE_SENTINEL"))
    assert seal(client, owner, episode).status_code == 200
    return owner, episode


@pytest.fixture
def sessions(db_session):
    return sessionmaker(bind=db_session.get_bind(), autoflush=False)


def claim_job(sessions, project_id, space=SPACE):
    with sessions() as session:
        return EngineeringService(EngineeringRepository(session)).claim_next_vector_job(project_id, space, lease_for=LEASE)


def test_embedding_uses_only_sealed_input_and_leaves_released_job_pending(client, archived_event, sessions):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    assert client.post(event_url(owner, episode) + "/release").status_code == 200
    encoder = FixtureEncoder()
    vector = VectorJobEmbeddingExecutor(sessions, encoder).execute(claim)

    assert encoder.inputs == [render_event_vector_input(episode["title"], SUMMARY)]
    assert "RAW_SOURCE_SENTINEL" not in encoder.inputs[0]
    assert vector == pytest.approx((0.6, 0.8))
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert (job.state, job.last_error_code) == ("pending", None)
        assert session.get(EventVectorJobClaim, claim.job_id).token == claim.token


@pytest.mark.parametrize("change", [
    {"project_id": "foreign-project"},
    {"event_id": "wrong-event"},
    {"token": "old-token"},
    {"input_format": "other-format"},
    {"input_sha256": "0" * 64},
    {"space": EmbeddingSpace("another-model", 2)},
])
def test_rejects_modified_claim_before_inference(archived_event, sessions, change):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    encoder = FixtureEncoder()
    with pytest.raises(EngineeringConflictError):
        VectorJobEmbeddingExecutor(sessions, encoder).execute(replace(claim, **change))
    assert encoder.inputs == []


def test_rejects_source_fingerprint_drift_before_inference(archived_event, sessions):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])
    with sessions.begin() as session:
        session.get(EngineeringEvent, episode["id"]).title = "Unexpected title"

    encoder = FixtureEncoder()
    with pytest.raises(EngineeringConflictError, match="fingerprint"):
        VectorJobEmbeddingExecutor(sessions, encoder).execute(claim)
    assert encoder.inputs == []


def test_delete_during_inference_discards_the_vector(client, archived_event, sessions):
    owner, episode = archived_event
    claim = claim_job(sessions, owner["id"])

    def embed(_):
        assert client.delete(event_url(owner, episode)).status_code == 204
        return [3.0, 4.0]

    with pytest.raises(EngineeringConflictError, match="no longer available"):
        VectorJobEmbeddingExecutor(sessions, FixtureEncoder(embed)).execute(claim)
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id) is None


@pytest.mark.parametrize("provider_fails", [False, True])
def test_expired_attempt_cannot_publish_a_vector_or_overwrite_new_lease(archived_event, sessions, monkeypatch, provider_fails):
    owner, _ = archived_event
    monkeypatch.setattr(engineering, "utc_now", lambda: START)
    claim = claim_job(sessions, owner["id"])
    replacement = None

    def embed(_):
        nonlocal replacement
        monkeypatch.setattr(engineering, "utc_now", lambda: START + LEASE)
        replacement = claim_job(sessions, owner["id"])
        if provider_fails:
            raise RuntimeError("late provider failure")
        return [3.0, 4.0]

    with pytest.raises(EngineeringConflictError, match="no longer current"):
        VectorJobEmbeddingExecutor(sessions, FixtureEncoder(embed)).execute(claim)
    assert replacement.job_id == claim.job_id and replacement.token != claim.token
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert (job.state, job.last_error_code) == ("pending", None)
        assert session.get(EventVectorJobClaim, claim.job_id).token == replacement.token


def provider_error(_):
    raise RuntimeError("provider printed a sensitive passage")


@pytest.mark.parametrize(("embed", "code"), [
    (provider_error, "encoding_failed"),
    (lambda _: [1.0], "invalid_embedding"),
    (lambda _: [0.0, 0.0], "invalid_embedding"),
    (lambda _: [float("nan"), 1.0], "invalid_embedding"),
])
def test_embedding_failure_records_only_safe_stage_and_code(archived_event, sessions, embed, code):
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"])
    with pytest.raises(VectorEmbeddingError) as raised:
        VectorJobEmbeddingExecutor(sessions, FixtureEncoder(embed)).execute(claim)
    assert str(raised.value) == code
    with sessions() as session:
        job = session.get(EventVectorJob, claim.job_id)
        assert (job.state, job.last_error_stage, job.last_error_code) == ("failed", "embedding", code)
        assert job.last_failed_at is not None
        assert session.get(EventVectorJobClaim, claim.job_id) is None


def test_fastembed_cached_snapshot_produces_real_vector(archived_event, sessions, monkeypatch):
    snapshot = os.getenv("MEMORYHUB_TEST_FASTEMBED_MODEL_DIR")
    if not snapshot:
        pytest.skip("Set MEMORYHUB_TEST_FASTEMBED_MODEL_DIR to the local BGE model snapshot.")
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    model_directory = Path(snapshot)
    encoder = FastEmbedEncoder(model_name="BAAI/bge-small-zh-v1.5", revision=model_directory.name,
                               model_directory=model_directory)
    owner, _ = archived_event
    claim = claim_job(sessions, owner["id"], encoder.space)
    vector = VectorJobEmbeddingExecutor(sessions, encoder).execute(claim)

    assert len(vector) == encoder.space.dimensions == 512
    assert hypot(*vector) == pytest.approx(1.0)
    query = encoder.space.unit_vector(encoder.embed_query("缓存穿透"))
    assert len(query) == 512 and hypot(*query) == pytest.approx(1.0)
    with sessions() as session:
        assert session.get(EventVectorJob, claim.job_id).state == "pending"
