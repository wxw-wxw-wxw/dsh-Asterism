"""Score frozen synthetic hybrid candidates with DashScope and evaluate a cutoff."""

import argparse
from hashlib import sha256
import json
from math import inf, nextafter
from pathlib import Path
import sys
from time import perf_counter


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.models.engineering import EngineeringEvent
from app.schemas.engineering import EventSummary
from app.services.dashscope_rerank import RERANK_MODEL, DashScopeReranker, RerankUnavailable
from app.services.reranked_retrieval import POOL_LIMIT, rerank_document


def frozen_candidates():
    fixture_bytes = (ROOT / "evals/cases/vector-reranker-zh.json").read_bytes()
    fixture = json.loads(fixture_bytes)
    report = json.loads((ROOT / "evals/results/vector-reranker-zh-v1.json").read_bytes())
    digest = sha256(fixture_bytes).hexdigest()
    if not report["synthetic"] or report["fixture_sha256"] != digest or report["pool_size"] != POOL_LIMIT:
        raise ValueError("The candidate report must match the fixed synthetic fixture and pool size.")
    events = {event["id"]: event for event in fixture["events"] if event.get("scope", "active") == "active"}
    documents = {key: rerank_document(EngineeringEvent(title=event["title"], summary=EventSummary(
        goal=event["title"], facts=event["facts"], outcome="unverified",
    ).model_dump(mode="json"))) for key, event in events.items()}
    queries = {row["id"]: row for row in fixture["queries"]}
    cases = []
    for row in report["rows"]:
        case = queries[row["id"]]
        if any(row[field] != case[field] for field in ("q", "expected", "split")):
            raise ValueError("The archived query does not match the frozen synthetic case.")
        labels = [label for label, _ in row["rankings"]["hybrid"][:POOL_LIMIT]]
        cases.append((case, labels, [documents[label] for label in labels]))
    return digest, cases


def measure(rows):
    negatives = [score for row in rows if row["split"] == "calibration" and row["expected"] is None
                 for _, score in row["reranked"]]
    if not negatives or max(negatives) >= 1:
        return {"min_score": None, "holdout": None}
    cutoff = nextafter(max(negatives), inf)
    held_out = [row for row in rows if row["split"] == "holdout"]
    positives = [row for row in held_out if row["expected"] is not None]
    negatives = [row for row in held_out if row["expected"] is None]

    def admitted(row):
        return [label for label, score in row["reranked"] if score >= cutoff][:3]

    return {"min_score": cutoff, "holdout": {
        "positive_count": len(positives), "negative_count": len(negatives),
        "hybrid_correct_top3": sum(row["expected"] in row["hybrid"][:3] for row in positives),
        "reranked_correct_top3_after_filter": sum(row["expected"] in admitted(row) for row in positives),
        "no_target_queries_with_results": sum(bool(admitted(row)) for row in negatives),
    }}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="Write a report for the fixed synthetic corpus.")
    args = parser.parse_args()
    if args.output.exists() or not args.output.parent.is_dir():
        parser.error("Choose a new output file in an existing directory.")
    digest, cases = frozen_candidates()
    rows = []
    try:
        ranker = DashScopeReranker.from_environment(for_calibration=True)
        for case, labels, documents in cases:
            started = perf_counter()
            scores = ranker.rank(case["q"], documents)
            rows.append({**case, "hybrid": labels, "reranked": [(labels[position], score) for position, score in scores],
                         "latency_ms": (perf_counter() - started) * 1000})
    except RerankUnavailable:
        parser.exit(1, f"DashScope rerank unavailable after {len(rows)} synthetic queries. Check credentials and base URL.\n")
    metrics = measure(rows)
    with args.output.open("x", encoding="utf-8") as target:
        json.dump({"model": RERANK_MODEL, "fixture_sha256": digest, "metrics": metrics, "rows": rows},
                  target, ensure_ascii=False, indent=2)
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
