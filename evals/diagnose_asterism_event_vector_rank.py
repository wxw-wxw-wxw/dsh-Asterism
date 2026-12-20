"""Explain first-page event misses on a copy of a frozen SQLite and Chroma pair."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from unittest.mock import patch

from replay_asterism_event_recall import CACHED_MODEL, FLAG, REVISION, ROOT, digest, uid
from serve_asterism_event_recall_arm import copy_snapshot


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def diagnose(replay_path, snapshot, directory):
    from fastapi.testclient import TestClient

    from app.main import app
    from app.services import library_event_search as search

    replay = read_json(replay_path)
    fixture = ROOT / replay["artifacts"]["pressure"]["fixture"]
    assert digest(fixture) == replay["artifacts"]["pressure"]["fixtureSha256"]
    manifest = copy_snapshot(snapshot, directory, fixture)
    names = {event["id"]: name for name, event in manifest["events"].items()}
    events = manifest["events"]
    rows = []
    select = search.select_vector_candidates

    def ranked(candidates, library):
        order = []
        for rank, item in enumerate(candidates, 1):
            name = names[str(item.event_id)]
            assert events[name]["library"] == library and events[name]["status"] == "active"
            order.append({"rank": rank, "event": name, "distance": item.distance})
        return order

    with TestClient(app) as client:
        deadline = monotonic() + 45
        while app.state.vector_query_encoder is None and monotonic() < deadline:
            sleep(0.1)
        encoder = app.state.vector_query_encoder
        assert encoder is not None
        index = app.state.vector_index
        query_index = index.query_candidates
        for source in replay["rows"]:
            case = manifest["cases"][source["caseId"]]
            library = case["library"]
            url = f"/session-library-bindings/{uid(library)}/search"
            raw_pool, checked_pool = [], []

            def record_index(*args, **kwargs):
                candidates = query_index(*args, **kwargs)
                raw_pool.extend(ranked(candidates, library))
                return candidates

            def record_selection(*args, **kwargs):
                candidates = select(*args, **kwargs)
                checked_pool.append((args, kwargs["limit"], ranked(candidates, library)))
                return candidates

            with patch.object(search, "select_vector_candidates", side_effect=record_selection), \
                    patch.object(index, "query_candidates", side_effect=record_index):
                response = client.get(url, params=source["query"])
                response.raise_for_status()
            results = [{"event": names[hit["event_id"]], "matchedFields": hit["matched_fields"]}
                       for hit in response.json()["events"]]
            assert results == source["results"]["pressure"]["hits"], "Production response differs from the frozen replay"
            assert len(checked_pool) <= 1
            candidate_limit, verified, expanded = None, [], []
            if checked_pool:
                args, candidate_limit, verified = checked_pool[0]
                library_size = sum(event["library"] == library and event["status"] == "active" for event in events.values())
                expanded = ranked(select(*args, limit=library_size), library)
                assert expanded[:len(verified)] == verified, "Expanded query changed the original ranking"
            # A third semantic result is a counterfactual only for queries with no literal hits.
            semantic_only = bool(results) and all(hit["matchedFields"] == ["semantic"] for hit in results)
            third_semantic = [item["event"] for item in verified if item["distance"] <= search.MAX_SEMANTIC_DISTANCE][:3] if semantic_only else None
            target_ranks = {}
            for target, returned_rank in source["results"]["pressure"]["expectedRanks"].items():
                match = next((item for item in expanded if item["event"] == target), None)
                in_pool = any(item["event"] == target for item in verified)
                if returned_rank is not None:
                    reason = "returned"
                elif not checked_pool:
                    reason = "semantic_search_not_used"
                elif match is None:
                    reason = "absent_from_scope_validated_index"
                elif match["distance"] > search.MAX_SEMANTIC_DISTANCE:
                    reason = "over_distance_threshold"
                elif not in_pool:
                    reason = "outside_production_candidate_pool"
                else:
                    reason = "outside_response_slots"
                target_ranks[target] = {"vectorRank": match["rank"] if match else None,
                                        "distance": match["distance"] if match else None,
                                        "inVerifiedProductionPool": in_pool, "returnedRank": returned_rank,
                                        "reason": reason}
            rows.append({"case": case["id"], "query": source["query"], "returned": results,
                         "productionCandidateLimit": candidate_limit, "rawChromaPool": raw_pool,
                         "verifiedProductionPool": verified, "expandedVerifiedPool": expanded,
                         "ifThreeSemanticSlots": third_semantic, "targets": target_ranks})
    missing = [(row, event, status) for row in rows for event, status in row["targets"].items()
               if status["returnedRank"] is None]
    summary = {"archivedResponsesVerified": len(rows), "casesWithMissingTargets": len({row["case"] for row, _, _ in missing}),
               "missingQueryTargetPairs": len(missing),
               "missesWithinThresholdAndProductionPool": sum(status["reason"] == "outside_response_slots"
                                                            for _, _, status in missing),
               "missesRecoveredInThreeSlotProjection": sum(event in (row["ifThreeSemanticSlots"] or [])
                                                           for row, event, _ in missing)}
    return {"replay": replay_path.relative_to(ROOT).as_posix(), "replaySha256": digest(replay_path),
            "fixtureSha256": manifest["fixture_sha256"],
            "searchImplementationSha256": digest(ROOT / "backend/app/services/library_event_search.py"),
            "model": encoder.space.model_key, "dimensions": encoder.space.dimensions,
            "semanticDistanceThreshold": search.MAX_SEMANTIC_DISTANCE,
            "externalModelRequests": 0, "summary": summary, "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("replay", type=lambda path: Path(path).resolve())
    parser.add_argument("snapshot", type=lambda path: Path(path).resolve())
    parser.add_argument("output", type=lambda path: Path(path).resolve())
    parser.add_argument("--worker-dir", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.worker_dir is not None:
        report = diagnose(args.replay, args.snapshot, args.worker_dir)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        print(json.dumps(report["summary"]))
        return
    if args.output.exists() or not CACHED_MODEL.is_dir():
        parser.error("Use a new report path and the existing local embedding snapshot.")
    state = ROOT / "experiments/dsh-local/.state"
    cache = state / "em014-b"
    with TemporaryDirectory(prefix="asterism-vector-rank-", dir=state) as temporary:
        directory = Path(temporary)
        env = {**os.environ, "HF_HUB_OFFLINE": "1", FLAG: "1", "MEMORYHUB_CHROMA_PATH": "",
               "MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH": "0",
               "MEMORYHUB_DATABASE_URL": f"sqlite:///{directory.as_posix()}/eval.db",
               "MEMORYHUB_EMBEDDING_MODEL": "BAAI/bge-small-zh-v1.5", "MEMORYHUB_EMBEDDING_REVISION": REVISION,
               "MEMORYHUB_EMBEDDING_MODEL_DIR": str(CACHED_MODEL),
               "PYTHONPATH": os.pathsep.join(map(str, (ROOT / "backend", ROOT / "backend/.venv/Lib/site-packages",
                                                       cache / "venv/Lib/site-packages")))}
        # Let the child close the copied SQLite and Chroma handles before Windows cleans the directory.
        subprocess.run([sys.executable, "-X", "utf8", str(Path(__file__).resolve()), str(args.replay), str(args.snapshot),
                        str(args.output), "--worker-dir", temporary], env=env, check=True)


if __name__ == "__main__":
    main()
