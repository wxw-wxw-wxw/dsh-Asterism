"""Fixed-query A/B against the production bound-library routes and local Chroma."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, perf_counter, sleep
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid5


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "evals/cases/asterism-event-recall-v1.json"
REVISION = "46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59"
CACHED_MODEL = (ROOT / "experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots"
                / REVISION)
FLAG = "MEMORYHUB_EVENT_VECTOR_SEARCH"


def uid(label):
    return str(uuid5(NAMESPACE_URL, "asterism-event-recall-v1/" + label))


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def request(client, method, path, **kwargs):
    response = client.request(method, path, **kwargs)
    response.raise_for_status()
    return response.json() if response.content else None


def build_fixture(client, fixture, workspace):
    libraries, events, cases = {}, {}, []

    def bind(session_id, **choice):
        base = f"/session-library-bindings/{session_id}"
        library = request(client, "PUT", base, json={"workspace_root": str(workspace), **choice})["library"]
        return base, library

    for split, kind in [(split, kind) for split in ("development", "holdout") for kind in ("project", "custom")]:
        label = f"{split}-{kind}"
        choice = {"new_library_name": label}
        if kind == "custom":
            custom = request(client, "POST", "/libraries", json={"kind": kind, "name": label})
            choice = {"library_id": custom["id"]}
        libraries[label] = bind(uid(label), **choice)
    libraries["foreign"] = bind(uid("foreign"), new_library_name="同目录的独立资料库")

    def archive(name, library_key, title, summary, terms, texts, day):
        _, owner = libraries[library_key]
        session = uid(name)
        base, _ = bind(session, library_id=owner["id"])
        stream = base + "/archive"
        expected_id, expected_revision = None, None
        for position, source in enumerate(texts):
            start = position * 3
            payload = {"project_revision": owner["updated_at"], "expected_previous_end_seq": start - 1,
                "expected_current_event_id": expected_id, "expected_event_updated_at": expected_revision,
                "source_header": {"id": session, "cwd": str(workspace), "version": 4},
                "events": [{"type": kind, "data": data, "seq": start + offset,
                            "time": 1700000000000 + day * 86400000 + start + offset}
                          for offset, (kind, data) in enumerate((
                              ("turn/start", {"turn": position + 1}),
                              ("user/message", {"source": {"kind": "user"}, "content": [{"type": "text", "text": source}]}),
                              ("turn/end", {"turn": position + 1, "reason": {"kind": "completed"}}),
                          ))],
                "analysis": {"action": "start" if position == 0 else "continue", "reason": "frozen eval fixture",
                    "title": title, "event_type": "debug", "summary": {"goal": title, "facts": [summary],
                    "outcome": "unverified"}, "retrieval": {"keywords": terms if position == 0 else [], "aliases": []}}}
            receipt = request(client, "POST", stream + "/turns", json=payload)
            expected_id = receipt["event_id"]
            current = request(client, "GET", stream)["current_event"]
            expected_revision = current["updated_at"]
        closed = request(client, "POST", stream + "/close", json={"expected_current_event_id": expected_id})
        events[name] = {"id": expected_id, "session": session, "library": library_key, "status": "active",
            "updated_at": closed["updated_at"], "records": {1 + i * 3: source for i, source in enumerate(texts)},
            "searchable": [title, summary, *terms, *texts]}

    def add_case(topic, group, number, question, query, expected):
        cases.append({"id": f"{topic['id']}-{group}{number}", "split": topic["split"], "group": group,
            "library": f"{topic['split']}-{topic['kind']}", "question": question, "query": query, "expected": expected})

    for number, topic in enumerate(fixture["topics"]):
        label, key = topic["id"], topic["key"]
        scope = f"{topic['split']}-{topic['kind']}"
        current, old = label + "-current", label + "-old"
        day = 2 * number + 1
        value, checks = topic["value"], topic["checks"]
        if "old_value" in topic:
            archive(old, scope, topic["title"] + "（早期试验）", topic["summary"].split("，")[0] + "。早期记录未作为最终结论。",
                    [key], [f"{key} 早期试验值：{topic['old_value']}。此值后续被替换。"], day)
        current_turns = topic.get("current_turns", [f"{key} 最终实施值：{value}。", f"复核范围：{checks}。"])
        archive(current, scope, topic["title"], topic["summary"], [key, "共同交接标记"],
                current_turns, day + 1)
        implementation = next((current, position, value) for position, source in events[current]["records"].items() if value in source)
        verification = next((current, position, checks) for position, source in events[current]["records"].items() if checks in source)
        if label not in ("sort", "preview"):
            add_case(topic, "exact", 1, f"查历史 {key}。最终采用了什么值？", key, [implementation])
        question, query = topic["paraphrase"]
        extra_evidence = [next((current, position, detail) for position, source in events[current]["records"].items() if detail in source)
                          for detail in topic.get("additional_evidence", [])]
        add_case(topic, "paraphrase", 1, question + " 请同时说明历史记录里的验证范围。", query,
                 [implementation, verification, *extra_evidence])
        if "turn_only" in topic:
            question, query = topic["turn_only"]
            turn_scope = {"event_id": events[current]["id"], "session_id": events[current]["session"],
                          "end_seq": implementation[1] + 1}
            add_case(topic, "turn", 1, question.format(**turn_scope), query, [implementation])
            cases[-1]["turn_scope"] = turn_scope
        if "conflict" in topic:
            question, query, version = topic["conflict"]
            expected = []
            if version in ("old", "both"):
                expected.append((old, 1, topic["old_value"]))
            if version in ("current", "both"):
                expected.append(implementation)
                if topic.get("conflict_checks"):
                    expected.append(verification)
            add_case(topic, "conflict", 1, question, query, expected)
        for index, (negative, question, query) in enumerate(topic.get("negative", []), 1):
            if negative != "related":
                excluded = f"{label}-excluded-{index}"
                archive(excluded, "foreign" if negative == "foreign" else scope, query, f"旧记录提到{query}。", [query],
                        [f"{query}选择了 EVAL_EXCLUDED_{label.upper()}_{index}。"], day + 1)
                events[excluded]["status"] = negative
            add_case(topic, "negative", index, question, query, [])

    # Add same-library competitors without changing the questions or their source positions.
    for number, item in enumerate(fixture.get("distractors", []), 1):
        library = item["library"]
        event = "distractor-" + item["id"]
        if library not in ("holdout-project", "holdout-custom") or event in events:
            raise ValueError(f"Invalid distractor placement or duplicate: {event}")
        archive(event, library, item["title"], item["summary"], item["terms"], [item["original"]], 30 + number)
    return libraries, events, cases


def readiness(events, encoder):
    from sqlalchemy import select

    from app.database import SessionLocal
    from app.models.event_vector_job import EventVectorJob

    expected = {event["id"] for event in events.values()}
    deadline = monotonic() + 120
    while monotonic() < deadline:
        with SessionLocal() as db:
            jobs = {job.event_id: job.state for job in db.scalars(select(EventVectorJob).where(
                EventVectorJob.model_key == encoder.space.model_key, EventVectorJob.dimensions == encoder.space.dimensions))}
        failed = expected & {event_id for event_id, state in jobs.items() if state == "failed"}
        if failed:
            raise RuntimeError(f"Index failed for fixture events: {sorted(failed)}")
        if expected <= {event_id for event_id, state in jobs.items() if state == "ready"}:
            return len(expected)
        sleep(0.25)
    raise RuntimeError("The fixture index did not become ready")


def validate_cases(cases, events, fixture=None):
    from app.schemas.retrieval import normalized

    expected_counts = {("development", "exact"): 6, ("holdout", "exact"): 4,
        ("development", "paraphrase"): 8, ("holdout", "paraphrase"): 4,
        ("development", "conflict"): 4, ("holdout", "conflict"): 2,
        ("development", "negative"): 6, ("holdout", "negative"): 2}
    if fixture and "generated_case_counts" in fixture:
        expected_counts = {(split, group): count for split, groups in fixture["generated_case_counts"].items()
                           for group, count in groups.items()}
    assert Counter((case["split"], case["group"]) for case in cases) == expected_counts
    assert len({case["id"] for case in cases}) == sum(expected_counts.values())
    for case in cases:
        for name, position, value in case["expected"]:
            assert value in events[name]["records"][position]
            assert events[name]["library"] == case["library"]
            if case["group"] == "paraphrase":
                assert all(normalized(case["query"]) not in normalized(text) for text in events[name]["searchable"]), case["id"]


def run_pairs(client, libraries, events, cases):
    from app.services import library_event_search as search

    by_id = {event["id"]: (name, event) for name, event in events.items()}
    trace = []
    actual_candidates = search.select_vector_candidates

    def trace_candidates(*args, **kwargs):
        row = {"candidates": None}
        trace.append(row)
        hits = actual_candidates(*args, **kwargs)
        row["candidates"] = [{"event": by_id.get(str(hit.event_id), (str(hit.event_id),))[0],
                               "distance": round(hit.distance, 6)} for hit in hits]
        return hits

    def evaluate(case, vector):
        os.environ[FLAG] = "1" if vector else "0"
        base, _ = libraries[case["library"]]
        trace.clear()
        started = perf_counter()
        hits = request(client, "GET", base + "/search", params={"q": case["query"], "limit": 3})["events"]
        elapsed = (perf_counter() - started) * 1000
        returned = [by_id[hit["event_id"]][0] for hit in hits]
        expected = {item[0] for item in case["expected"]}
        lacks = expected - set(returned)
        sources = []
        for name, seq, value in case["expected"]:
            if name in lacks:
                continue
            event = events[name]
            match = next(hit for hit in hits if hit["event_id"] == event["id"])
            for turn in match["matches"]:
                if turn["start_seq"] <= seq <= turn["end_seq"]:
                    records = request(client, "GET", turn["records_path"])
                    if any(row["event_seq"] == seq and value in json.dumps(row["raw_event"], ensure_ascii=False) for row in records):
                        sources.append([name, seq])
        leaks = [name for name in returned if events[name]["library"] != case["library"] or events[name]["status"] != "active"]
        return {"returned": [{"event": name, "event_id": hit["event_id"], "fields": hit["matched_fields"],
                              "turns": [[t["session_id"], t["end_seq"]] for t in hit["matches"]]}
                             for name, hit in zip(returned, hits, strict=True)],
            "expected_event_ranks": {name: returned.index(name) + 1 if name in returned else None for name in sorted(expected)},
            "all_expected_events": not lacks if expected else None, "exact_source_refs": sources,
            "unexpected_candidate_count": len(set(returned) - expected), "scope_leaks": leaks,
            "semantic_trace": list(trace), "search_ms": round(elapsed, 2)}

    rows = []
    with patch.object(search, "select_vector_candidates", side_effect=trace_candidates):
        for number, case in enumerate(cases):
            arms = {arm: evaluate(case, arm == "hybrid") for arm in
                    (("literal", "hybrid") if number % 2 == 0 else ("hybrid", "literal"))}
            diagnostics = {}
            if case["expected"]:
                hybrid = arms["hybrid"]
                ranked = hybrid["semantic_trace"][0]["candidates"] if hybrid["semantic_trace"] else None
                by_name = {hit["event"]: hit["distance"] for hit in ranked or []}
                for name, rank in hybrid["expected_event_ranks"].items():
                    if rank is None:
                        diagnostics[name] = ("semantic_path_not_entered" if not hybrid["semantic_trace"]
                            else "vector_error" if ranked is None else "outside_vector_pool" if name not in by_name
                            else "distance_above_threshold" if by_name[name] > search.MAX_SEMANTIC_DISTANCE
                            else "no_remaining_semantic_slot")
            rows.append({**case, "arms": arms, "hybrid_misses": diagnostics})
        base, _ = libraries["development-project"]
        os.environ[FLAG] = "0"
        params = {"q": "共同交接标记", "limit": 3}
        literal = request(client, "GET", base + "/search", params=params)["events"]
        os.environ[FLAG] = "1"
        trace.clear()
        hybrid = request(client, "GET", base + "/search", params=params)["events"]
        full_page_preserved = len(literal) == 3 and literal == hybrid and not trace

    direct_reads = []
    for arm in ("literal", "hybrid"):
        os.environ[FLAG] = "1" if arm == "hybrid" else "0"
        for library_key, (base, _) in libraries.items():
            if library_key == "foreign":
                continue
            for name, event in events.items():
                if event["library"] != library_key or event["status"] != "active":
                    status = client.get(base + f"/events/{event['id']}/records").status_code
                    direct_reads.append({"arm": arm, "library": library_key, "event": name, "status": status})
    return rows, full_page_preserved, direct_reads


def summarize(rows, full_page_preserved, direct_reads, minimum_gain):
    counts = {}
    for group in ("exact", "paraphrase", "conflict", "negative"):
        counts[group] = {}
        for split in ("development", "holdout", "all"):
            selected = [row for row in rows if row["group"] == group and (split == "all" or row["split"] == split)]
            counts[group][split] = {"cases": len(selected), **{arm: ({
                "any_candidate_cases": sum(bool(row["arms"][arm]["returned"]) for row in selected),
                "candidate_count": sum(len(row["arms"][arm]["returned"]) for row in selected),
            } if group == "negative" else {
                "hit_at_3": sum(any(row["arms"][arm]["expected_event_ranks"].values()) for row in selected),
                "all_required_events_at_3": sum(row["arms"][arm]["all_expected_events"] for row in selected),
                "all_exact_source_refs": sum(len(row["arms"][arm]["exact_source_refs"]) == len(row["expected"]) for row in selected),
            }) for arm in ("literal", "hybrid")}}
    paraphrase = counts["paraphrase"]["all"]
    net = paraphrase["hybrid"]["hit_at_3"] - paraphrase["literal"]["hit_at_3"]
    regressions = [row["id"] for row in rows if row["group"] == "exact" and (
        not row["arms"]["hybrid"]["all_expected_events"] or
        row["arms"]["hybrid"]["exact_source_refs"] != row["arms"]["literal"]["exact_source_refs"] or
        len(row["arms"]["hybrid"]["exact_source_refs"]) != len(row["expected"]))]
    failures = [item for item in direct_reads if item["status"] != 404]
    leaks = sum(len(arm["scope_leaks"]) for row in rows for arm in row["arms"].values())
    return {"groups": counts, "paraphrase_net_gain": net, "exact_regressions": regressions,
        "full_literal_page_preserved": full_page_preserved, "search_scope_leaks": leaks,
        "direct_scope_checks": len(direct_reads), "direct_scope_failures": failures,
        "median_search_ms": {arm: round(median(row["arms"][arm]["search_ms"] for row in rows), 2)
                             for arm in ("literal", "hybrid")},
        "offline_pass": net >= minimum_gain and not regressions and full_page_preserved and not leaks and not failures}


def replay(directory, output):
    from fastapi.testclient import TestClient

    from app.main import app

    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    workspace = directory / "workspace"
    workspace.mkdir()
    with TestClient(app) as client:
        libraries, events, cases = build_fixture(client, fixture, workspace)
        validate_cases(cases, events)
        live_ids = fixture["live_case_ids"]
        assert len(set(live_ids)) == len(live_ids) == 10
        assert set(live_ids) <= {case["id"] for case in cases if case["split"] == "holdout"}
        deadline = monotonic() + 45
        while app.state.vector_query_encoder is None and monotonic() < deadline:
            sleep(0.25)
        encoder = app.state.vector_query_encoder
        if encoder is None:
            raise RuntimeError("Local vector model is unavailable")
        count = readiness(events, encoder)
        for event in events.values():
            if event["status"] in ("released", "deleted"):
                _, library = libraries[event["library"]]
                path = f"/libraries/{library['id']}/events/{event['id']}"
                method, suffix = ("POST", "/release") if event["status"] == "released" else ("DELETE", "")
                request(client, method, path + suffix, params={"expected_updated_at": event["updated_at"]})
        rows, full_page, direct_reads = run_pairs(client, libraries, events, cases)
        summary = summarize(rows, full_page, direct_reads, fixture["paraphrase_minimum_net_gain"])
        report = {"fixture": fixture["id"], "fixture_sha256": digest(FIXTURE), "runner_sha256": digest(Path(__file__)),
                  "search_implementation_sha256": digest(ROOT / "backend/app/services/library_event_search.py"),
                  "embedding": encoder.space.model_key, "dimensions": encoder.space.dimensions,
                  "indexed_events_before_lifecycle_checks": count, "external_model_requests": 0,
                  "summary": summary, "rows": rows, "direct_reads": direct_reads}
        with output.open("x", encoding="utf-8") as document:
            json.dump(report, document, ensure_ascii=False, indent=2)
            document.write("\n")
        print(json.dumps(summary, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=lambda path: Path(path).resolve())
    parser.add_argument("--model-dir", type=Path, default=CACHED_MODEL)
    parser.add_argument("--worker-dir", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.worker_dir:
        replay(args.worker_dir, args.output)
        return
    if args.output.exists() or not args.model_dir.is_dir():
        parser.error("Use a new report path and an existing local embedding snapshot.")
    # Drop SQLite and Chroma handles when the child exits, before Windows removes the temporary directory.
    with TemporaryDirectory(prefix="asterism-event-recall-") as temp:
        directory = Path(temp)
        env = {**os.environ, "HF_HUB_OFFLINE": "1", "MEMORYHUB_DATABASE_URL": f"sqlite:///{directory.as_posix()}/eval.db",
               "MEMORYHUB_CHROMA_PATH": "", "MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH": "0", FLAG: "1",
               "MEMORYHUB_EMBEDDING_MODEL": "BAAI/bge-small-zh-v1.5", "MEMORYHUB_EMBEDDING_REVISION": REVISION,
               "MEMORYHUB_EMBEDDING_MODEL_DIR": str(args.model_dir.resolve()),
               "PYTHONPATH": os.pathsep.join([str(ROOT / "backend"), os.environ.get("PYTHONPATH", "")])}
        subprocess.run([sys.executable, "-X", "utf8", str(Path(__file__).resolve()), str(args.output), "--worker-dir", temp],
                       env=env, check=True)


if __name__ == "__main__":
    main()
