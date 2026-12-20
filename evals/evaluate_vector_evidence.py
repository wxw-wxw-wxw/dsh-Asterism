"""Test local evidence verification on the empty-result branch of the frozen reranker."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from compare_vector_reranking import POOL_SIZE, RETURN_LIMIT, ROOT, run


FIXTURE = ROOT / "evals" / "cases" / "vector-evidence-zh.json"
FROZEN_REPORT = ROOT / "evals" / "results" / "vector-reranker-zh-v1.json"
VERIFIER_MODEL = "MoritzLaurer/mDeBERTa-v3-base-mnli-xnli"
WEIGHTS = Path("onnx/model_quantized.onnx")
PIPELINE = "hybrid_reranker"
QUERY_PREFIX = "查一下这条历史，"
FALLBACK_CANDIDATES = 2
FACTS_PER_CANDIDATE = 2


class EvidenceVerifier:
    def __init__(self, snapshot: Path, threads: int) -> None:
        from onnxruntime import InferenceSession, SessionOptions
        from tokenizers import Tokenizer

        config = json.loads((snapshot / "config.json").read_text(encoding="utf-8"))
        self.labels = [config["id2label"][str(index)].lower() for index in range(3)]
        if set(self.labels) != {"entailment", "neutral", "contradiction"}:
            raise ValueError("The verifier must expose the three expected NLI labels.")
        self.entailment_index = self.labels.index("entailment")
        self.tokenizer = Tokenizer.from_file(str(snapshot / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=512)
        self.tokenizer.enable_padding(pad_id=config["pad_token_id"], pad_token="[PAD]")
        options = SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self.model = InferenceSession(str(snapshot / WEIGHTS), options, providers=["CPUExecutionProvider"])
        self.input_names = {item.name for item in self.model.get_inputs()}

    def assess(self, claim: str, facts: list[str]) -> list[tuple[str, float]]:
        if not facts:
            return []
        encoded = self.tokenizer.encode_batch([(fact, claim) for fact in facts])
        inputs = {
            "input_ids": [item.ids for item in encoded],
            "attention_mask": [item.attention_mask for item in encoded],
            "token_type_ids": [item.type_ids for item in encoded],
        }
        logits, = self.model.run(["logits"], {name: np.asarray(inputs[name], dtype=np.int64) for name in self.input_names})
        if logits.shape != (len(facts), 3) or not np.all(np.isfinite(logits)):
            raise RuntimeError("The verifier must return three finite logits per premise and claim.")
        likelihoods = np.exp(logits - logits.max(axis=1, keepdims=True))
        likelihoods /= likelihoods.sum(axis=1, keepdims=True)
        return [(self.labels[row.argmax()], float(row[self.entailment_index])) for row in likelihoods]


def collect_evidence(rows, facts_by_event, verifier, rerank_cutoff):
    for row in rows:
        ranking = row["rankings"][PIPELINE]
        baseline = [label for label, score in ranking if score > rerank_cutoff][:RETURN_LIMIT]
        row["frozen_reranker"] = baseline
        row["checked_candidates"] = []
        row["evidence"] = []
        row["verifier_ms"] = 0.0
        if baseline:
            continue

        started = perf_counter()
        claim = row["q"].removeprefix(QUERY_PREFIX)
        candidates = [label for label, _ in ranking[:FALLBACK_CANDIDATES]]
        facts = [(label, fact_index, fact) for label in candidates
                 for fact_index, fact in enumerate(facts_by_event[label][:FACTS_PER_CANDIDATE])]
        assessed = verifier.assess(claim, [fact for _, _, fact in facts])
        row["checked_candidates"] = candidates
        row["evidence"] = [{"event": label, "fact_index": fact_index, "fact": fact,
                            "verdict": verdict, "support_score": score}
                           for (label, fact_index, fact), (verdict, score) in zip(facts, assessed, strict=True)]
        row["verifier_ms"] = (perf_counter() - started) * 1000


def assess_results(rows):
    negative_calibration_scores = [fact["support_score"] for row in rows
                                   if row["split"] == "calibration" and row["expected"] is None
                                   for fact in row["evidence"] if fact["verdict"] == "entailment"]
    cutoff = max([0.5, *negative_calibration_scores])
    for row in rows:
        qualifying = [fact for fact in row["evidence"]
                      if fact["verdict"] == "entailment" and fact["support_score"] > cutoff]
        row["rescued_by_evidence"] = max(qualifying, key=lambda fact: fact["support_score"], default=None)
        winner = row["rescued_by_evidence"]
        row["reranker_with_evidence"] = row["frozen_reranker"] or ([winner["event"]] if winner else [])

    holdout = [row for row in rows if row["split"] == "holdout"]
    positives = [row for row in holdout if row["expected"] is not None]
    negatives = [row for row in holdout if row["expected"] is None]
    rescued = [row for row in holdout if row["rescued_by_evidence"] is not None]
    correct_rescues = [row for row in rescued if row["rescued_by_evidence"]["event"] == row["expected"]]
    incorrect_rescues = [row for row in rescued if row not in correct_rescues]
    grounded = [row for row in correct_rescues if row["rescued_by_evidence"]["fact_index"] == row["evidence_index"]]
    checked = [row for row in holdout if row["checked_candidates"]]

    def summarize(key, with_verifier):
        latency = [row["latency_ms"][PIPELINE] + (row["verifier_ms"] if with_verifier else 0.0) for row in holdout]
        return {
            "correct_events": sum(row["expected"] in row[key] for row in positives),
            "positive_count": len(positives), "negative_queries_returned": sum(bool(row[key]) for row in negatives),
            "negative_count": len(negatives),
            "irrelevant_results": sum(label != row["expected"] for row in holdout for label in row[key]),
            "latency_p50_ms": float(np.percentile(latency, 50)), "latency_p95_ms": float(np.percentile(latency, 95)),
        }

    augmented = summarize("reranker_with_evidence", True)
    return {
        "support_cutoff_exclusive": cutoff,
        "frozen_reranker": summarize("frozen_reranker", False), "reranker_with_evidence": augmented,
        "fallback_queries": len(checked), "holdout_count": len(holdout),
        "fallback_positive_candidates_contain_target": sum(row["expected"] in row["checked_candidates"] for row in positives),
        "fallback_positive_count": sum(bool(row["checked_candidates"]) for row in positives),
        "correct_rescues": [row["id"] for row in correct_rescues],
        "grounded_rescues": [row["id"] for row in grounded],
        "incorrect_rescues": [row["id"] for row in incorrect_rescues],
        "verifier_increment_p95_ms": float(np.percentile([row["verifier_ms"] for row in checked], 95)) if checked else None,
        "agent_admission_screen_passed": augmented["negative_queries_returned"] == 0
        and augmented["correct_events"] >= 6 and bool(grounded) and not incorrect_rescues,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("embedding_snapshot", type=Path)
    parser.add_argument("reranker_snapshot", type=Path)
    parser.add_argument("verifier_snapshot", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=1)
    args = parser.parse_args()
    if args.threads < 1:
        parser.error("--threads must be positive")

    fixture_bytes, frozen_bytes = FIXTURE.read_bytes(), FROZEN_REPORT.read_bytes()
    fixture, frozen = json.loads(fixture_bytes), json.loads(frozen_bytes)
    embedding = args.embedding_snapshot.resolve(strict=True)
    reranker = args.reranker_snapshot.resolve(strict=True)
    snapshot = args.verifier_snapshot.resolve(strict=True)
    if (embedding.name, reranker.name, POOL_SIZE, RETURN_LIMIT) != (
        frozen["embedding_revision"], frozen["reranker_revision"], frozen["pool_size"], frozen["return_limit"],
    ):
        parser.error("Model revisions and candidate limits must match the frozen reranker experiment.")

    report = run(fixture, embedding, reranker, args.threads)
    # Discard the earlier helper's fixture-calibrated predictions. Only the frozen cutoff is used here.
    for row in report["rows"]:
        del row["accepted"]
    rerank_cutoff = frozen["holdout_metrics"][PIPELINE]["cutoff_exclusive"]
    facts_by_event = {event["id"]: event["facts"] for event in fixture["events"]}
    started = perf_counter()
    verifier = EvidenceVerifier(snapshot, args.threads)
    load_ms = (perf_counter() - started) * 1000
    verifier.assess("用于预热的句子", ["用于预热的摘要事实"])
    collect_evidence(report["rows"], facts_by_event, verifier, rerank_cutoff)
    metrics = assess_results(report["rows"])
    report.update(fixture_sha256=sha256(fixture_bytes).hexdigest(), frozen_report_sha256=sha256(frozen_bytes).hexdigest(),
                  frozen_rerank_cutoff=rerank_cutoff, verifier_model=VERIFIER_MODEL, verifier_revision=snapshot.name,
                  verifier_weight_bytes=(snapshot / WEIGHTS).stat().st_size, verifier_load_ms=load_ms, holdout_metrics=metrics)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"fixture_sha256": report["fixture_sha256"], "holdout_metrics": metrics}, indent=2))


if __name__ == "__main__":
    main()
