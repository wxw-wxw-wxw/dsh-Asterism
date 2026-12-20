"""Compare two-query plans for the WAL questions missed in the live Knowledge holdout."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from compare_knowledge_retrieval import ROOT, evaluate, project_hit


BASELINE = ROOT / "evals/results/asterism-knowledge-budget-holdout-2026-11-15.json"
SETTING = "MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH"

# Keep the second query fixed within a language. The first either covers one
# subquestion or includes terms from both. These are manual plans, without answer terms.
PLANS = {
    "wal-concurrency-and-manual-checkpoint": {
        "chinese": (
            "WAL 读写 并发 写者",
            "WAL 读写 并发 写者 手动 检查点 默认",
            "WAL 手动 检查点 默认",
        ),
        "english": (
            "WAL concurrency readers writers",
            "WAL concurrency readers writers application initiated checkpoint",
            "WAL application initiated checkpoint",
        ),
    },
    "wal-threshold-and-cloud-retention": {
        "chinese": (
            "WAL 自动检查点 触发 页数",
            "WAL 自动检查点 触发 页数 S3 检查点备份 保留 天数",
            "S3 WAL 检查点备份 保留 天数",
        ),
        "english": (
            "WAL autocheckpoint threshold pages",
            "WAL autocheckpoint threshold pages S3 checkpoint backup retention days",
            "S3 checkpoint backup retention days",
        ),
    },
}

THRESHOLD_CASE = "wal-threshold-and-cloud-retention"
# Run after the comparison. These probes keep the S3 query from the split plan.
THRESHOLD_PROBES = {
    "add_checkpoint_term": "WAL autocheckpoint threshold pages checkpoint",
    "pragma_name": "PRAGMA wal_autocheckpoint pages",
}


def evidence_ranks(items, hits):
    ranks = {}
    for item in items:
        target = item["support"]
        if target is None:
            continue
        for rank, hit in enumerate(hits, 1):
            if hit["filename"] == target["filename"] and target["passage"] in hit["text"]:
                ranks[item["id"]] = rank
                break
    return ranks


def query_evidence(query, items, search, verify_hit):
    response = search(query, True)
    hits = response["matches"]
    assert len(hits) <= 3
    for hit in hits:
        verify_hit(hit)
    return {"query": query, "retrieval": response["retrieval"],
            "hits": [project_hit(hit) for hit in hits], "evidenceRanks": evidence_ranks(items, hits)}


def trial(cases, archived, passages, search, verify_hit):
    assert len(passages) == archived["pairedReplay"]["current_passages"]
    assert not any("s3" in hit["text"].lower() or "retention" in hit["text"].lower() for hit in passages)
    rows = []
    for arm, setting in (("off", "0"), ("on", "1")):
        os.environ[SETTING] = setting
        for case_id, plans in PLANS.items():
            live = next(row for row in archived["live"][arm]["turns"] if row["id"] == case_id)
            original = tuple(call["query"] for call in live["calls"])
            assert len(original) == 2 and all(not call["cross_language"] for call in live["calls"])
            strategies = {"archived": original}
            for language, (focused, broad, followup) in plans.items():
                strategies[f"{language}_broad_first"] = (broad, followup)
                strategies[f"{language}_split"] = (focused, followup)
            items = cases[case_id]["items"]
            assert len(evidence_ranks(items, passages)) == sum(item["support"] is not None for item in items)
            for strategy, queries in strategies.items():
                decisions = [query_evidence(query, items, search, verify_hit) for query in queries]
                supported = {item for result in decisions for item in result["evidenceRanks"]}
                row = {"arm": arm, "case": case_id, "plan": strategy, "searches": decisions,
                       "covered": [item["id"] for item in items if item["id"] in supported],
                       "missed": [item["id"] for item in items if item["support"] and item["id"] not in supported],
                       "absentInCorpus": [item["id"] for item in items if item["support"] is None],
                       "returnedChunks": sum(len(result["hits"]) for result in decisions)}
                if strategy == "archived":
                    recorded = [json.loads(result["content"][0]["text"]) for result in live["results"]]
                    assert len(recorded) == len(decisions) and all(result["status"] in ("ok", "empty") for result in recorded)
                    row["liveOrderReproduced"] = all(
                        result["hits"] == [project_hit(hit) for hit in previous["data"]["matches"]]
                        for result, previous in zip(decisions, recorded, strict=True)
                    )
                rows.append(row)
    probes = []
    for arm, setting in (("off", "0"), ("on", "1")):
        os.environ[SETTING] = setting
        split = next(row for row in rows if row["arm"] == arm and row["case"] == THRESHOLD_CASE
                     and row["plan"] == "english_split")
        for name, query in THRESHOLD_PROBES.items():
            first = query_evidence(query, cases[THRESHOLD_CASE]["items"], search, verify_hit)
            probes.append({"arm": arm, "probe": name, "searches": [first, split["searches"][1]]})
    return {"rows": rows, "postHocThresholdProbes": probes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    baseline_bytes = BASELINE.read_bytes()
    archived = json.loads(baseline_bytes)
    inputs = {}
    for key in ("corpus", "fixture"):
        content = (ROOT / archived[key]).read_bytes()
        assert sha256(content).hexdigest() == archived[f"{key}Sha256"]
        inputs[key] = json.loads(content)
    cases = {row["id"]: row for row in inputs["fixture"]["cases"]}
    fixture = {"documents": inputs["corpus"]["documents"], "old_versions": {}, "cases": []}
    prior = os.environ.get(SETTING)
    try:
        with TemporaryDirectory(prefix="asterism-knowledge-subquestions-") as directory:
            report = evaluate(fixture, Path(directory), None,
                              keyword_trial=lambda *args: trial(cases, archived, *args))
    finally:
        if prior is None:
            os.environ.pop(SETTING, None)
        else:
            os.environ[SETTING] = prior
    archive = {"baseline": BASELINE.relative_to(ROOT).as_posix(), "baselineSha256": sha256(baseline_bytes).hexdigest(),
               "corpusSha256": archived["corpusSha256"], "fixtureSha256": archived["fixtureSha256"],
               "externalCalls": 0, "searchesPerPlan": 2, **report}
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(archive, output, indent=2, ensure_ascii=False)
        output.write("\n")
    for row in report["rows"]:
        print(row["arm"], row["case"], row["plan"], "coverage", len(row["covered"]),
              "chunks", row["returnedChunks"])


if __name__ == "__main__":
    main()
