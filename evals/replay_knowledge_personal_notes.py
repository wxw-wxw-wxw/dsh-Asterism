"""Compare keyword and local Chroma evidence on versionless Chinese personal notes."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


MODES = ("default_keyword", "combined_keyword", "chroma_vector", "combined_then_vector_on_empty")


def load_documents(manifest):
    documents = dict(manifest.get("documents", {}))
    digests = {}
    for filename in manifest.get("repoDocs", ()):
        if Path(filename).name != filename or filename in documents:
            raise ValueError(f"Expected a unique document basename: {filename}")
        original = (Path(__file__).resolve().parents[1] / "docs" / filename).read_bytes()
        documents[filename] = original.decode("utf-8-sig")
        digests[filename] = sha256(original).hexdigest()
    return documents, digests


def run_cases(passages, cases, search, verify):
    totals = defaultdict(Counter)
    latencies = defaultdict(list)
    rows = []
    for case in cases:
        expected = case["claims"]
        assert all(any(supports(claim, hit) for hit in passages) for claim in expected), case["id"]
        for form in ("natural", "focused"):
            query = case[form]
            results = {}
            for mode, combined in (("default_keyword", "0"), ("combined_keyword", "1"), ("chroma_vector", "0")):
                with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": combined}):
                    start = perf_counter()
                    results[mode] = search(query, True, mode="vector" if mode == "chroma_vector" else "keyword")
                    latencies[case["split"], form, mode].append((perf_counter() - start) * 1000)
            results["combined_then_vector_on_empty"] = (results["combined_keyword"] if results["combined_keyword"]["matches"]
                                                         else results["chroma_vector"])
            row = {"id": case["id"], "split": case["split"], "form": form, "query": query,
                   "expected": len(expected), "results": {}}
            for mode in MODES:
                response = results[mode]
                hits = response["matches"]
                assert len(hits) <= 3
                for hit in hits:
                    verify(hit)
                    assert not hit.get("source_product") and not hit.get("source_release")
                ranks = [next((i for i, hit in enumerate(hits, 1) if supports(claim, hit)), None) for claim in expected]
                totals[case["split"], form, mode].update(
                    queries=1, expected=len(expected), at1=ranks.count(1), at3=sum(rank is not None for rank in ranks),
                    noAnswerQueries=int(not expected), noAnswerWithHits=int(not expected and bool(hits)),
                    noAnswerHits=0 if expected else len(hits), passages=len(hits),
                    reciprocalRank=sum(1 / rank for rank in ranks if rank is not None),
                )
                row["results"][mode] = {"mode": response.get("retrieval"), "ranks": ranks,
                                        "refs": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
            rows.append(row)
    summary = {}
    for (split, form, mode), stats in totals.items():
        result = dict(stats)
        result["meanReciprocalRank"] = round(result.pop("reciprocalRank") / max(1, stats["expected"]), 4)
        samples = latencies[split, form, mode]
        if samples:
            result["medianHttpMs"] = round(median(samples), 3)
        summary.setdefault(split, {}).setdefault(form, {})[mode] = result
    return {"summary": summary, "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = args.fixture.read_bytes()
    manifest = json.loads(data)
    documents, digests = load_documents(manifest)
    fixture = {"documents": documents, "old_versions": {}, "cases": []}
    cases = manifest["cases"]
    assert {case["split"] for case in cases} == ({"transfer"} if digests else {"development", "holdout"})
    assert len({case["id"] for case in cases}) == len(cases)
    flags = {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1", "HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, production_vector_snapshot=args.model,
                          keyword_trial=lambda passages, search, verify: run_cases(passages, cases, search, verify))
    report.update(suite=manifest["suite"], fixtureSha256=sha256(data).hexdigest(),
                  modelRevision=args.model.name, vectorStore="chroma", externalCalls=0)
    if digests:
        report["repoDocumentSha256"] = digests
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for split, split_data in report["summary"].items():
        print(json.dumps({split: {form: {mode: [stats["at1"], stats["at3"], stats["noAnswerWithHits"]]
                                        for mode, stats in form_data.items()} for form, form_data in split_data.items()}}))


if __name__ == "__main__":
    main()
