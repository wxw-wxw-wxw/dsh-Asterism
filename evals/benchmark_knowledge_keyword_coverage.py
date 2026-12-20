"""Measure the isolated keyword retrieval path with increasingly many current chunks."""

import argparse
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from statistics import median
import sqlite3
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from uuid import UUID, uuid4

from compare_knowledge_keyword_coverage import LIMIT, keyword_coverage
from compare_knowledge_retrieval import FIXTURE, conflict_corpora, current_passages, seed, upload
from knowledge_keyword_sqlite import sqlite_keyword_coverage
from fastapi import Response
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.api.knowledge import KNOWLEDGE_PROMPT_PREFIX, prompt_access, retrieve_documents
from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.main import app
from app.repositories.engineering import EngineeringRepository
from app.services.engineering import EngineeringService


LIVE_REPORT = FIXTURE.parent.parent / "results/asterism-knowledge-keyword-coverage-live-2026-11-14.json"
SIZES = (55, 1000, 10000, 30000)
REPEATS = 20
WARMUPS = 3
CHUNKS_PER_DOCUMENT = 200
BACKGROUND_SUBJECTS = (
    "构建环境巡检", "备份状态核对", "流水线维护", "监控日报", "版本发布记录",
    "生产账号盘点", "同步作业监控", "文件大小上限统计",
)
BACKGROUND_TEXT = (
    "维护记录用于交接和回溯。值班人员按批次记录检查日期、负责小组和工作单编号。"
    "记录包括任务处理状态、接口响应类别、通知渠道和当班备注。"
    "如果发现异常，先核对采样区间、关联日志和历史告警，再把可复现步骤补充到维护工单。"
    "例会结束后归档现有记录，由下一个轮值小组签收。"
)


def background_documents(start_index, stop_index):
    for start in range(start_index, stop_index, CHUNKS_PER_DOCUMENT):
        stop = min(start + CHUNKS_PER_DOCUMENT, stop_index)
        text = "\n\n".join(
            f"## {BACKGROUND_SUBJECTS[index % len(BACKGROUND_SUBJECTS)]} {index:06d}\n"
            f"交接档案 {index:06d}。{BACKGROUND_TEXT * (1 + index % 4)}"
            for index in range(start, stop)
        )
        yield f"benchmark-background-{start:06d}.md", text, stop - start


def add_background(client, start_index, stop_index):
    """Import size-controlled noise through the regular Markdown import and splitter."""
    for filename, text, count in background_documents(start_index, stop_index):
        document = upload(client, filename, text)
        if document["chunk_count"] != count:
            raise ValueError("Background Markdown no longer produces one chunk per heading")


def time_query(sessions, session_id, request_id, query, expected, expected_count, *, compare_sqlite, sqlite_first):
    with sessions() as session:
        service = EngineeringService(EngineeringRepository(session))
        session.connection().exec_driver_sql("BEGIN")
        try:
            prompt_access(session_id, request_id, service, Response())
            started = perf_counter()
            lexical = retrieve_documents(query, service, limit=LIMIT, fallback=True)
            after_lexical = perf_counter()
            mode = lexical["retrieval"]["mode"]
            if mode not in ("empty", "single_term"):
                raise ValueError(f"Expected a partial-match query, got {mode}")
            if compare_sqlite and sqlite_first:
                sqlite_started = perf_counter()
                sqlite_hits = sqlite_keyword_coverage(session, query)
                sqlite_ms = (perf_counter() - sqlite_started) * 1000
            python_started = perf_counter()
            passages = current_passages(session)
            after_load = perf_counter()
            python_hits = [hit for hit, _, _ in keyword_coverage(query, passages)]
            after_rank = perf_counter()
            if compare_sqlite and not sqlite_first:
                sqlite_started = perf_counter()
                sqlite_hits = sqlite_keyword_coverage(session, query)
                sqlite_ms = (perf_counter() - sqlite_started) * 1000
            actual = [(hit["filename"], hit["version"], hit["chunk"], hit["text"]) for hit in python_hits]
            if len(passages) != expected_count or actual != expected:
                raise ValueError("Corpus size or ranking drifted during the benchmark")
            lexical_ms = (after_lexical - started) * 1000
            phases = {
                "lexical_ms": lexical_ms,
                "load_current_ms": (after_load - python_started) * 1000,
                "rank_ms": (after_rank - after_load) * 1000,
                "load_and_rank_ms": (after_rank - python_started) * 1000,
            }
            phases["search_ms"] = lexical_ms + phases["load_and_rank_ms"]
            if compare_sqlite:
                if sqlite_hits != python_hits:
                    raise ValueError(f"SQLite changed the ranked sources for {query}")
                phases.update(sqlite_rank_ms=sqlite_ms, sqlite_search_ms=lexical_ms + sqlite_ms)
            return mode, phases
        finally:
            session.rollback()


def summarize(samples):
    summary = {}
    for phase in samples[0]:
        values = sorted(sample[phase] for sample in samples)
        summary[phase] = {"median": round(median(values), 3), "p95": round(values[ceil(0.95 * len(values)) - 1], 3)}
    return summary


def verify_sqlite_queries(sessions, queries):
    with sessions() as session:
        passages = current_passages(session)
        for query in queries:
            expected = [hit for hit, _, _ in keyword_coverage(query, passages)]
            if sqlite_keyword_coverage(session, query) != expected:
                raise ValueError(f"SQLite changed the selected sources for {query}")


def benchmark(directory, corpus, cases, base_count, *, compare_sqlite, verification_queries):
    db_file = directory / "evaluation.db"
    engine = create_engine("sqlite:///" + db_file.as_posix(), connect_args={"check_same_thread": False})
    configure_sqlite_foreign_keys(engine)
    sessions = sessionmaker(bind=engine)
    Base.metadata.create_all(engine)

    def db():
        with sessions() as session:
            yield session

    app.dependency_overrides[get_db] = db
    client = TestClient(app)
    try:
        seed(client, corpus)
        if compare_sqlite:
            verify_sqlite_queries(sessions, verification_queries)
        session_id = uuid4()
        request_id = UUID(KNOWLEDGE_PROMPT_PREFIX + str(uuid4())[len(KNOWLEDGE_PROMPT_PREFIX):])
        client.put(f"/session-library-bindings/{session_id}", json={"workspace_root": str(directory),
                   "new_library_name": "Keyword benchmark"}).raise_for_status()
        client.put(f"/knowledge/sessions/{session_id}/prompts/{request_id}").raise_for_status()
        previous_count = base_count
        runs = []
        for size in SIZES:
            add_background(client, previous_count - base_count, size - base_count)
            previous_count = size
            samples = {row["questionId"]: [] for row in cases}
            modes = {}
            for repeat in range(WARMUPS + REPEATS):
                for row in cases:
                    case_id = row["questionId"]
                    expected = [(hit["filename"], hit["version"], hit["chunk"], hit["text"])
                                for hit in row["searches"][0]["matches"]]
                    mode, timing = time_query(sessions, session_id, request_id, row["searchQuery"], expected, size,
                                              compare_sqlite=compare_sqlite, sqlite_first=repeat % 2 == 0)
                    modes[case_id] = mode
                    if repeat >= WARMUPS:
                        samples[case_id].append(timing)
            all_samples = [item for group in samples.values() for item in group]
            runs.append({"current_passages": size, "database_bytes": db_file.stat().st_size,
                         "timing_ms": summarize(all_samples),
                         "queries": [{"id": key, "lexical_mode": modes[key], "timing_ms": summarize(value)}
                                     for key, value in samples.items()]})
            print(f"Measured {size} passages", file=sys.stderr, flush=True)
        return runs
    finally:
        client.close()
        app.dependency_overrides.pop(get_db, None)
        engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--sqlite-compare", action="store_true", help="Compare SQLite and Python in alternating order.")
    args = parser.parse_args()
    live_bytes = LIVE_REPORT.read_bytes()
    live = json.loads(live_bytes)
    fixture_bytes = FIXTURE.read_bytes()
    fixture = json.loads(fixture_bytes)
    _, corpora, provenance = conflict_corpora(fixture)
    if (live["state"] != "complete" or not live["synthetic"] or live["corpus"]["currentPassages"] != SIZES[0]
            or live["evidence"]["backgroundSha256"] != sha256(fixture_bytes).hexdigest()
            or live["evidence"]["distractorsSha256"] != provenance["distractors_sha256"]
            or len(live["cases"]) != 3 or not all(row["rankingMatchedOffline"] for row in live["cases"])):
        raise ValueError("Unexpected live keyword reference")
    _, documents, old_versions = corpora[-1]
    corpus = {"documents": documents, "old_versions": old_versions}
    queries = list(dict.fromkeys([row[key] for row in fixture["cases"] for key in ("query", "terms")] + [
        "凭据校验 暂停队列", "warm-standby failover", "obsolete-tulip-614 retired", "退款 退款 到账",
    ]))
    with TemporaryDirectory() as directory:
        runs = benchmark(Path(directory), corpus, live["cases"], live["corpus"]["currentPassages"],
                         compare_sqlite=args.sqlite_compare, verification_queries=queries)
    report = {"synthetic": True, "external_calls": 0, "sqlite": sqlite3.sqlite_version,
              "reference_sha256": sha256(live_bytes).hexdigest(), "warmups_per_query": WARMUPS, "repeats_per_query": REPEATS,
              "background_chars_per_chunk": [len(BACKGROUND_TEXT) * count for count in range(1, 5)],
              "ranking_checked_each_iteration": True, "runs": runs}
    if args.sqlite_compare:
        report["sqlite_comparison"] = {"alternates_order": True, "same_read_snapshot": True, "parity_queries": len(queries)}
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for run in runs:
        print(json.dumps({key: value for key, value in run.items() if key != "queries"}))


if __name__ == "__main__":
    main()
