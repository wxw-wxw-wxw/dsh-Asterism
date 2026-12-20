"""Compare SQLite FTS5 ranking on the same queries as the Knowledge keyword replay."""

import argparse
from contextlib import closing
from math import ceil
import json
import os
from pathlib import Path
import sqlite3
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns
from unittest.mock import patch

from compare_knowledge_retrieval import LIMIT, evaluate
from replay_knowledge_keyword_rank import legacy_keyword_ranking, load_replay_inputs, upper_phrases
from replay_knowledge_short_queries import rated

from app.schemas.retrieval import normalized
from app.services.knowledge import document_query


TOKENIZERS = ("unicode61", "trigram")
MODES = ("combined_keywords", *TOKENIZERS, "trigram_empty", "trigram_reserved")


def match_expression(query, tokenizer):
    """Quote each original term. Use the same query text for both tokenizers."""
    _, terms = document_query(normalized(query))
    terms = [term for term in terms if any(char.isalnum() for char in term) and len(term) >= (3 if tokenizer == "trigram" else 2)]
    literals = dict.fromkeys([*(phrase for phrase, _ in upper_phrases(query)), *terms])
    return " OR ".join('"' + literal.replace('"', '""') + '"' for literal in literals)


def fts_ranking(database, passages, tokenizer, query, scope):
    expression = match_expression(query, tokenizer)
    if not expression:
        return []
    filter_sql = " AND source_product = ? AND source_release = ?" if scope else ""
    parameters = [expression, *([scope["source_product"], scope["source_release"]] if scope else []), LIMIT]
    rows = database.execute(f"SELECT rowid FROM {tokenizer} WHERE {tokenizer} MATCH ?{filter_sql} ORDER BY rank, rowid LIMIT ?", parameters)
    return [passages[rowid - 1] for (rowid,) in rows]


def build_index(database, passages, tokenizer):
    assert tokenizer in TOKENIZERS
    database.execute(f"CREATE VIRTUAL TABLE {tokenizer} USING fts5(body, source_product UNINDEXED, source_release UNINDEXED, tokenize='{tokenizer}')")
    database.executemany(f"INSERT INTO {tokenizer} (body,source_product,source_release) VALUES (?,?,?)", (
        (normalized(hit["text"]), hit.get("source_product"), hit.get("source_release")) for hit in passages))
    database.commit()


def guarded_trigram(original, results, retrieval):
    """Keep exact matches and test a single reserved candidate for multi-term fallback."""
    baseline_ids = {hit["citation_id"] for hit in original}
    on_empty = results if not original else original
    if retrieval != "multi_term_coverage" or not results or results[0]["citation_id"] in baseline_ids:
        return on_empty, on_empty
    return on_empty, [*original[:LIMIT - 1], results[0]]


def replay(report, passages, search, verify):
    cases = {item["id"]: item for item in report["manifest"]["cases"]}
    assert all(item["split"] == "development" for item in cases.values())
    passages = sorted(passages, key=lambda hit: (hit["filename"], hit["chunk"], hit["document_id"]))
    rows, turns = [], {}
    index_stats = {}
    durations = {tokenizer: [] for tokenizer in TOKENIZERS}
    with closing(sqlite3.connect(":memory:")) as database:
        page_size, = database.execute("PRAGMA page_size").fetchone()
        for tokenizer in TOKENIZERS:
            before, = database.execute("PRAGMA page_count").fetchone()
            started = perf_counter_ns()
            build_index(database, passages, tokenizer)
            after, = database.execute("PRAGMA page_count").fetchone()
            index_stats[tokenizer] = {"buildMs": round((perf_counter_ns() - started) / 1_000_000, 2),
                                      "allocatedBytes": (after - before) * page_size}
        for request in report["searchRequests"]:
            assert request["status"] == 200
            case, query = cases[request["id"]], request["query"]
            scope = {key: request[arg] for key, arg in (("source_product", "sourceProduct"), ("source_release", "sourceRelease")) if request.get(arg)}
            assert len(scope) in (0, 2)
            actual = search(query, True, source=scope)
            output = {"combined_keywords": rated(actual, case["claims"], verify)}
            indexed = {}
            for tokenizer in TOKENIZERS:
                started = perf_counter_ns()
                hits = fts_ranking(database, passages, tokenizer, query, scope)
                durations[tokenizer].append((perf_counter_ns() - started) / 1_000_000)
                indexed[tokenizer] = hits
                assert all(all(hit.get(key) == value for key, value in scope.items()) for hit in hits)
                output[tokenizer] = rated({"matches": hits, "retrieval": {"mode": tokenizer}}, case["claims"], verify)
            variants = guarded_trigram(actual["matches"], indexed["trigram"], actual["retrieval"]["mode"])
            for mode, hits in zip(MODES[-2:], variants, strict=True):
                output[mode] = rated({"matches": hits, "retrieval": {"mode": mode}}, case["claims"], verify)
            rows.append({"id": case["id"], "arm": request["arm"], "query": query, "scope": scope, "results": output})
            coverage = turns.setdefault((case["id"], request["arm"]), {mode: set() for mode in MODES})
            for mode in MODES:
                coverage[mode].update(output[mode]["claimRanks"])
    answerable = [(cases[key[0]], coverage) for key, coverage in turns.items() if cases[key[0]]["claims"]]
    negatives = [row for row in rows if not cases[row["id"]]["claims"]]
    summary = {mode: {
        "claimsFound": sum(len(coverage[mode]) for _, coverage in answerable),
        "addedClaims": sum(len(coverage[mode] - coverage["combined_keywords"]) for _, coverage in answerable),
        "lostClaims": sum(len(coverage["combined_keywords"] - coverage[mode]) for _, coverage in answerable),
        "fullEvidenceTurns": sum(len(coverage[mode]) == len(case["claims"]) for case, coverage in answerable),
        "negativeQueriesWithCandidates": sum(bool(row["results"][mode]["hits"]) for row in negatives),
        "extraCandidatesOnNoAnswerQueries": sum(len({(hit["filename"], hit["chunk"]) for hit in row["results"][mode]["hits"]}
             - {(hit["filename"], hit["chunk"]) for hit in row["results"]["combined_keywords"]["hits"]}) for row in negatives),
    } for mode in MODES}
    for tokenizer, samples in durations.items():
        index_stats[tokenizer]["medianQueryMs"] = round(median(samples), 3)
    return {"queries": len(rows), "claims": sum(len(case["claims"]) for case, _ in answerable),
            "answerableTurns": len(answerable), "negativeQueries": len(negatives), "summary": summary,
            "inMemoryIndex": index_stats, "rows": rows}


def measure_scale(report, passages, directory):
    queries = list(dict.fromkeys(row["query"] for row in report["searchRequests"]))
    measurements = []
    for factor in (1, 5, 10):
        corpus = passages * factor
        for tokenizer in TOKENIZERS:
            path = directory / f"{tokenizer}-{len(corpus)}.db"
            with closing(sqlite3.connect(path)) as database:
                started = perf_counter_ns()
                build_index(database, corpus, tokenizer)
                build_ms = (perf_counter_ns() - started) / 1_000_000
                for query in queries:
                    fts_ranking(database, corpus, tokenizer, query, {})
                times = []
                for _ in range(10):
                    for query in queries:
                        started = perf_counter_ns()
                        fts_ranking(database, corpus, tokenizer, query, {})
                        times.append((perf_counter_ns() - started) / 1_000_000)
            measurements.append({"tokenizer": tokenizer, "passages": len(corpus), "bytes": path.stat().st_size,
                                 "buildMs": round(build_ms, 2), "medianMs": round(median(times), 3),
                                 "p95Ms": round(sorted(times)[ceil(.95 * len(times)) - 1], 3), "samples": len(times)})
    return {"scope": "local FTS index only", "method": "replicate frozen passages to measure footprint and latency", "measurements": measurements}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--scale-only", action="store_true")
    args = parser.parse_args()
    report, fixture, report_hash = load_replay_inputs(args.report, args.snapshot)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), legacy_keyword_ranking():
        with TemporaryDirectory(prefix="asterism-fts-replay-") as temp:
            directory = Path(temp)
            def trial(passages, search, verify):
                return measure_scale(report, passages, directory) if args.scale_only else replay(report, passages, search, verify)
            result = evaluate(fixture, directory, None, keyword_trial=trial)
    result.update({"externalCalls": 0, "sqliteVersion": sqlite3.sqlite_version, "reportSha256": report_hash})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"}))


if __name__ == "__main__":
    main()
