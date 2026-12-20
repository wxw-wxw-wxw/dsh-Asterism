"""Verify the frozen case set and replay development queries through the production search routes."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from compare_knowledge_retrieval import evaluate, project_hit
from score_asterism_rag import norm


def matches(claim, hit):
    return (claim["file"] == hit["filename"] and hit["start_line"] <= claim["line"] <= hit["end_line"]
            and norm(claim["anchor"]) in norm(hit["text"]))


def run(manifest, case_file, snapshot, *, combined=False, vector_model=None, question_text=False):
    plan_bytes = case_file.read_bytes()
    plan = json.loads(plan_bytes)
    cases = manifest["cases"]
    assert manifest["suite"] == plan["suite"]
    declared = [{**item, "claims": [{key: value for key, value in claim.items() if key != "line"}
                for claim in item["claims"]]} for item in cases]
    assert declared == plan["cases"], "Frozen questions do not match their declared plan"
    assert {doc["file"]: doc["url"] for doc in manifest["documents"]} == plan["documents"]
    counts = dict(Counter(item["split"] for item in cases))
    assert counts == plan["counts"] == {"development": 36, "holdout": 12}
    assert len({item["id"] for item in cases}) == 48
    anchors = {split: {(claim["file"], norm(claim["anchor"])) for item in cases if item["split"] == split
                       for claim in item["claims"]} for split in counts}
    assert not anchors["development"] & anchors["holdout"], "A held-out claim shares a development anchor"
    bodies = {}
    for doc in manifest["documents"]:
        file = doc["file"]
        payload = (snapshot / "corpus" / file).read_bytes()
        assert sha256(payload).hexdigest() == doc["sha256"], file
        bodies[file] = payload.decode()
    fixture = {"documents": bodies, "old_versions": {}, "cases": []}

    def fixed_trial(passages, search, verify_hit):
        for item in cases:
            for claim in item["claims"]:
                assert any(matches(claim, hit) for hit in passages), (item["id"], claim)
        rows = []
        # Holdout text is validated at import. Its queries are withheld from the baseline.
        for case in (item for item in cases if item["split"] == "development"):
            lookups = []
            found = set()
            for query in [case["question"]] if question_text else case["queries"]:
                response = search(query, True, mode="vector" if vector_model else "keyword")
                rejected = response.get("http_status") == 422
                assert not rejected or question_text, (case["id"], query)
                hits = response["matches"]
                assert len(hits) <= 3
                for hit in hits:
                    verify_hit(hit)
                ranks = {index: rank for index, claim in enumerate(case["claims"])
                         if (rank := next((n for n, hit in enumerate(hits, 1) if matches(claim, hit)), None)) is not None}
                found.update(ranks)
                lookups.append({"query": query, "mode": "rejected" if rejected else response["retrieval"]["mode"],
                                "hits": [project_hit(hit) for hit in hits], "claimRanks": ranks})
            rows.append({"id": case["id"], "domain": case["domain"], "type": case["type"], "claims": len(case["claims"]),
                         "claimsFound": len(found), "queries": lookups})
        answerable = [row for row in rows if row["claims"]]
        no_answer = [row for row in rows if not row["claims"]]
        return {"rows": rows, "summary": {"questions": len(rows), "queries": sum(len(row["queries"]) for row in rows),
                "answerable": len(answerable), "claims": sum(row["claims"] for row in answerable),
                "claimsFound": sum(row["claimsFound"] for row in answerable),
                "allEvidenceCases": sum(row["claimsFound"] == row["claims"] for row in answerable),
                "noAnswer": len(no_answer),
                **({"rejectedQueries": sum(item["mode"] == "rejected" for row in rows for item in row["queries"])}
                   if question_text else {}),
                "noAnswerWithCandidates": sum(any(item["hits"] for item in row["queries"]) for row in no_answer)}}

    flag = "MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH"
    previous = os.environ.get(flag)
    os.environ[flag] = "1" if combined else "0"
    try:
        with TemporaryDirectory(prefix="asterism-rag-fixed-") as temporary:
            baseline = evaluate(fixture, Path(temporary), None, keyword_trial=fixed_trial,
                                production_vector_snapshot=vector_model)
    finally:
        if previous is None:
            os.environ.pop(flag, None)
        else:
            os.environ[flag] = previous
    return {"suite": plan["suite"], "caseFileSha256": sha256(plan_bytes).hexdigest(), "counts": counts,
            **({"vectorModel": "BAAI/bge-small-zh-v1.5", "vectorRevision": vector_model.name,
                "vectorStore": "chroma"} if vector_model else {}),
            **({"querySource": "original-question"} if question_text else {}),
            "combinedKeywordSearch": combined,
            "documents": manifest["documents"], "locators": {item["id"]: [{"file": claim["file"], "line": claim["line"]}
                         for claim in item["claims"]] for item in cases}, "holdoutQueriesRun": 0, **baseline}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--combined", action="store_true")
    mode.add_argument("--vector-model", type=Path, help="Local BGE small zh snapshot directory")
    parser.add_argument("--question-text", action="store_true", help="Use original questions instead of curated queries")
    args = parser.parse_args()
    frozen = json.loads((args.snapshot / "manifest.json").read_text(encoding="utf-8"))
    result = run(frozen, args.cases, args.snapshot, combined=args.combined, vector_model=args.vector_model,
                 question_text=args.question_text)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result["summary"], ensure_ascii=False))
