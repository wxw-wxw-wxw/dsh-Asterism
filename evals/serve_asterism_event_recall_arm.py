"""Prepare one isolated production backend for the frozen real-Agent evaluation."""

import argparse
import json
import os
from contextlib import closing
from pathlib import Path
from shutil import copytree
import socket
import sqlite3
import sys
from threading import Thread
from time import monotonic, sleep

from replay_asterism_event_recall import FIXTURE, FLAG, ROOT, build_fixture, digest, readiness, request, validate_cases


def copy_snapshot(source: Path, directory: Path, fixture_path: Path):
    state = (ROOT / "experiments/dsh-local/.state").resolve()
    if source.parent.parent != state or not source.parent.name.startswith("event-recall-pair-") or source.name != "hybrid":
        raise ValueError("Snapshot must be a prior isolated hybrid Eval arm")
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    if manifest["fixture_sha256"] != digest(fixture_path):
        raise ValueError("Snapshot fixture differs")
    # Copy the SQLite/Chroma pair into the new arm. Never open the previous Chroma store for writing.
    with closing(sqlite3.connect((source / "eval.db").as_uri() + "?mode=ro", uri=True)) as original, \
            closing(sqlite3.connect(directory / "eval.db")) as new:
        original.backup(new)
    copytree(source / "eval.db.chroma", directory / "eval.db.chroma")
    for event in manifest["events"].values():
        event["records"] = {int(seq): text for seq, text in event["records"].items()}
    return manifest


def main(directory: Path, arm: str, snapshot: Path | None = None, fixture_path: Path = FIXTURE,
         semantic_only_slots: int | None = None):
    directory.mkdir(exist_ok=False)
    workspace = directory / "workspace"
    workspace.mkdir()
    previous = copy_snapshot(snapshot, directory, fixture_path) if snapshot else None
    os.environ["MEMORYHUB_DATABASE_URL"] = f"sqlite:///{directory.as_posix()}/eval.db"
    os.environ[FLAG] = "1" if arm == "hybrid" else "0"

    import httpx
    import uvicorn

    from app.main import app
    from app.services import library_event_search

    if semantic_only_slots is not None:
        if arm != "hybrid" or snapshot is None:
            raise ValueError("Slot comparison requires an isolated hybrid snapshot.")
        library_event_search.SEMANTIC_ONLY_SLOTS = semantic_only_slots

    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{listener.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="error"))
        worker = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        worker.start()
        try:
            deadline = monotonic() + 45
            while not server.started:
                if not worker.is_alive() or monotonic() > deadline:
                    raise RuntimeError("Isolated backend failed to start")
                sleep(0.1)
            with httpx.Client(base_url=origin, timeout=15, trust_env=False) as client:
                if previous:
                    libraries, events, cases = previous["libraries"], previous["events"], list(previous["cases"].values())
                else:
                    bound, events, cases = build_fixture(client, fixture, workspace)
                    libraries = {name: row["id"] for name, (_, row) in bound.items()}
                validate_cases(cases, events, fixture)
                if arm == "hybrid":
                    deadline = monotonic() + 45
                    while app.state.vector_query_encoder is None and monotonic() < deadline:
                        sleep(0.25)
                    if app.state.vector_query_encoder is None:
                        raise RuntimeError("Local encoder unavailable")
                    readiness({name: event for name, event in events.items() if not previous or event["status"] != "deleted"},
                              app.state.vector_query_encoder)
                for event in events.values():
                    if not previous and event["status"] in ("released", "deleted"):
                        library_id = libraries[event["library"]]
                        path = f"/libraries/{library_id}/events/{event['id']}"
                        method, suffix = ("POST", "/release") if event["status"] == "released" else ("DELETE", "")
                        request(client, method, path + suffix, params={"expected_updated_at": event["updated_at"]})
            manifest = {"fixture_sha256": digest(fixture_path), "origin": origin, "workspace": str(workspace),
                        "libraries": libraries,
                        "events": events, "cases": {case["id"]: case for case in cases}}
            if semantic_only_slots is not None:
                manifest["semantic_policy"] = {"empty_lexical_slots": library_event_search.SEMANTIC_ONLY_SLOTS,
                                               "max_distance": library_event_search.MAX_SEMANTIC_DISTANCE}
            (directory / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            print("ASTERISM_ARM_READY", flush=True)
            sys.stdin.buffer.read(1)
        finally:
            server.should_exit = True
            worker.join(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    absolute = lambda path: Path(path).resolve()
    parser.add_argument("directory", type=absolute)
    parser.add_argument("arm", choices=("literal", "hybrid"))
    parser.add_argument("snapshot", nargs="?", type=absolute)
    parser.add_argument("--fixture", default=FIXTURE, type=absolute)
    parser.add_argument("--semantic-only-slots", type=int, choices=(2, 3))
    args = parser.parse_args()
    main(args.directory, args.arm, args.snapshot, args.fixture, args.semantic_only_slots)
