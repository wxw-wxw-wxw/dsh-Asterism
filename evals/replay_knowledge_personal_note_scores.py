"""Calibrate vector score and margin rejection on development notes, then test on holdout."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import app, evaluate, passage_matrix, rank_passages
from knowledge_sentence_excerpt_trial import document_ids


SCORES = (0, .3, .35, .4, .45, .5, .55, .6, .65, .7, .75, .8, .85, .9)
MARGINS = (0, .005, .01, .02, .03, .04, .05, .07, .1, .15)


def candidate_rows(passages, cases, search, verify):
    encoder = app.state.knowledge_vectors[1].encoder
    matrix = passage_matrix(encoder, [hit["text"] for hit in passages])
    rows = []
    for case in cases:
        for form in ("natural", "focused"):
            query = case[form]
            real = search(query, True, mode="vector")["matches"]
            exact = rank_passages(encoder, passages, matrix, query)
            assert [hit["citation_id"] for hit in real] == [hit["citation_id"] for hit in exact], (case["id"], form)
            for hit in real:
                verify(hit)
            assert len(real) == 3
            margin = round(exact[0]["cosine"] - exact[1]["cosine"], 6)
            matched = [[i for i, claim in enumerate(case["claims"]) if supports(claim, hit)] for hit in real]
            hits = [{"file": hit["filename"], "line": hit["start_line"], "score": scored["cosine"], "facts": facts}
                    for hit, scored, facts in zip(real, exact, matched, strict=True)]
            rows.append({"id": case["id"], "split": case["split"], "form": form, "query": query,
                         "expected": len(case["claims"]), "margin": margin, "hits": hits})
    return rows


def metrics(rows, score, margin):
    result = {"questions": len(rows), "expectedFacts": sum(row["expected"] for row in rows), "evidenceAt3": 0,
              "evidenceAt1": 0, "noAnswerQuestions": sum(not row["expected"] for row in rows),
              "noAnswerWithCandidates": 0, "negativePassages": 0, "passages": 0}
    for row in rows:
        hits = [hit for hit in row["hits"] if hit["score"] >= score] if row["margin"] >= margin else []
        result["evidenceAt3"] += len({fact for hit in hits for fact in hit["facts"]})
        result["evidenceAt1"] += len(hits[0]["facts"]) if hits else 0
        result["noAnswerWithCandidates"] += int(not row["expected"] and bool(hits))
        result["negativePassages"] += 0 if row["expected"] else len(hits)
        result["passages"] += len(hits)
    return result


def calibrate(rows):
    report = {}
    threshold_groups = {"score_only": [(score, 0) for score in SCORES],
                        "margin_only": [(0, margin) for margin in MARGINS],
                        "both": [(score, margin) for score in SCORES for margin in MARGINS]}
    for form in ("natural", "focused"):
        development = [row for row in rows if row["form"] == form and row["split"] == "development"]
        holdout = [row for row in rows if row["form"] == form and row["split"] == "holdout"]
        arms = {"baseline": {"development": metrics(development, 0, 0), "holdout": metrics(holdout, 0, 0)}}
        for label, thresholds in threshold_groups.items():
            grid = [(metrics(development, *pair), pair) for pair in thresholds]
            safe = [entry for entry in grid if entry[0]["evidenceAt3"] == arms["baseline"]["development"]["evidenceAt3"]]
            selected = min(safe, key=lambda entry: (entry[0]["noAnswerWithCandidates"], entry[0]["negativePassages"],
                                                    entry[0]["passages"], *entry[1]))
            all_rejected = [entry for entry in grid if entry[0]["noAnswerWithCandidates"] == 0]
            strict = min(all_rejected, key=lambda entry: (-entry[0]["evidenceAt3"], *entry[1])) if all_rejected else None
            arms[label] = {"score": selected[1][0], "margin": selected[1][1], "development": selected[0],
                           "holdout": metrics(holdout, *selected[1]),
                           "rejectAllDevelopmentNegatives": None if strict is None else {
                               "score": strict[1][0], "margin": strict[1][1], "development": strict[0],
                               "holdout": metrics(holdout, *strict[1])}}
        report[form] = arms
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = args.fixture.read_bytes()
    manifest = json.loads(data)
    fixture = {"documents": manifest["documents"], "old_versions": {}, "cases": []}
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, production_vector_snapshot=args.model,
                          keyword_trial=lambda passages, search, verify: {
                              "rows": candidate_rows(passages, manifest["cases"], search, verify)})
    report.update(suite=manifest["suite"], fixtureSha256=sha256(data).hexdigest(), modelRevision=args.model.name,
                  externalCalls=0, comparedExactTop3=len(report["rows"]), calibrated=calibrate(report["rows"]))
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for kind, arms in report["calibrated"].items():
        print(json.dumps({kind: {arm: {split: [result[split]["evidenceAt3"], result[split]["noAnswerWithCandidates"],
                                               result[split]["negativePassages"]] for split in ("development", "holdout")}
                                 for arm, result in arms.items()}}))


if __name__ == "__main__":
    main()
