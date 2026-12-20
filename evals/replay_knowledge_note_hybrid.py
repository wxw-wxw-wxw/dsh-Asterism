"""Compare bounded semantic additions on synthetic and real versionless notes."""

import argparse
from collections import defaultdict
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
from replay_knowledge_personal_notes import load_documents


LIMIT = 3
WEAK_MODES = {"single_term", "multi_term_coverage"}
POLICIES = ("keyword", "empty_fallback", "spare_weak_slot", "one_weak_slot")


def weak_semantic_slot(keyword_hits, vector_hits, mode, *, spare_only):
    """Add a single distinct candidate without replacing any exact keyword result."""
    if not keyword_hits:
        return vector_hits[:LIMIT]
    if mode not in WEAK_MODES or spare_only and len(keyword_hits) >= LIMIT:
        return keyword_hits
    known = {hit["citation_id"] for hit in keyword_hits}
    candidate = next((hit for hit in vector_hits if hit["citation_id"] not in known), None)
    if candidate is None:
        return keyword_hits
    return [*keyword_hits[:LIMIT - 1], candidate]


def assess(hits, claims):
    return {
        "ranks": [next((n for n, hit in enumerate(hits, 1) if supports(claim, hit)), None) for claim in claims],
        "refs": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits],
        "textBytes": sum(len(hit["text"].encode("utf-8")) for hit in hits),
    }


def run_cases(passages, cases, search, verify):
    rows = []
    for case in cases:
        claims = case["claims"]
        assert all(any(supports(claim, hit) for hit in passages) for claim in claims), case["id"]
        # Use the first pre-existing keyword as a partial clue for a reproducible mixed query.
        forms = {"natural": case["natural"], "focused": case["focused"],
                 "mixed": f'{case["natural"]} {case["focused"].split()[0]}'}
        for form, query in forms.items():
            started = perf_counter()
            lexical = search(query, True)
            lexical_ms = (perf_counter() - started) * 1000
            if lexical.get("http_status") == 422:
                lexical["retrieval"] = {"mode": "rejected"}
            started = perf_counter()
            semantic = search(query, False, mode="vector")
            vector_ms = (perf_counter() - started) * 1000
            keyword_hits, vector_hits = lexical["matches"], semantic["matches"]
            mode = lexical["retrieval"]["mode"]
            stock = keyword_hits or vector_hits
            alternatives = dict(zip(POLICIES, (
                keyword_hits, stock,
                weak_semantic_slot(keyword_hits, vector_hits, mode, spare_only=True),
                weak_semantic_slot(keyword_hits, vector_hits, mode, spare_only=False),
            ), strict=True))
            if mode == "rejected":
                alternatives = dict.fromkeys(POLICIES, keyword_hits)
            for hits in alternatives.values():
                assert len(hits) <= LIMIT
            for hit in keyword_hits + vector_hits:
                verify(hit)
                assert not hit.get("source_product") and not hit.get("source_release")
            if mode == "exact":
                assert all(hits == keyword_hits for hits in alternatives.values())
            rows.append({"id": case["id"], "split": case["split"], "form": form, "query": query,
                         "expected": len(claims), "keywordMode": mode, "keywordCount": len(keyword_hits),
                         "lexicalMs": round(lexical_ms, 3), "vectorMs": round(vector_ms, 3),
                         "vector": assess(vector_hits, claims),
                         "arms": {arm: assess(hits, claims) for arm, hits in alternatives.items()}})
    return rows


def summarize(rows):
    grouped = defaultdict(list)
    for row in rows:
        grouped[row["split"], row["form"]].append(row)
    summary = {}
    for (split, form), group in grouped.items():
        result = {}
        for arm in POLICIES:
            positives = [row for row in group if row["expected"]]
            negatives = [row for row in group if not row["expected"]]
            stock = "empty_fallback"
            loss = sum(old is not None and new is None for row in positives
                       for old, new in zip(row["arms"][stock]["ranks"], row["arms"][arm]["ranks"], strict=True))
            result[arm] = {
                "complete": sum(all(rank is not None for rank in row["arms"][arm]["ranks"]) for row in positives),
                "answerable": len(positives),
                "noAnswerWithHits": sum(bool(row["arms"][arm]["refs"]) for row in negatives),
                "noAnswerQueries": len(negatives),
                "noAnswerPassages": sum(len(row["arms"][arm]["refs"]) for row in negatives),
                "textBytes": sum(row["arms"][arm]["textBytes"] for row in group),
                "changedNonemptyQueries": sum(bool(row["keywordCount"]) and row["arms"][stock]["refs"] != row["arms"][arm]["refs"] for row in group),
                "extraVectorLookups": sum(row["keywordMode"] in WEAK_MODES and bool(row["keywordCount"])
                                          and (arm == "one_weak_slot" or arm == "spare_weak_slot" and row["keywordCount"] < LIMIT)
                                          for row in group),
                "lostFactsVsEmptyFallback": loss,
            }
        summary.setdefault(split, {})[form] = {"arms": result, "queries": len(group),
            "weakNonempty": sum(row["keywordMode"] in WEAK_MODES and bool(row["keywordCount"]) for row in group),
            "medianLocalVectorMs": round(median(row["vectorMs"] for row in group), 3)}
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("fixtures", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report = {"modelRevision": args.model.name, "providerCalls": 0, "suites": {},
              "method": "Use SQLite keyword ranking and local Chroma on the same query. The comparison begins with an empty-only vector fallback, then permits one novel candidate on weak nonempty hits. All exact keyword hits are preserved and each result stays at or below three passages.",
              "limits": "Retrieval coverage only. Empty-only is a fixed-query comparison, not a recreation of agent tool gating. Mixed queries append one already-defined focused term equally for all policies, including no-answer controls."}
    env = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "0",
           "HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    for path in args.fixtures:
        data = path.read_bytes()
        manifest = json.loads(data)
        documents, digests = load_documents(manifest)
        fixture = {"documents": documents, "old_versions": {}, "cases": []}
        with (TemporaryDirectory(prefix="asterism-note-hybrid-") as directory, patch.dict(os.environ, env),
              patch("app.api.knowledge.uuid4", side_effect=document_ids(documents))):
            result = evaluate(fixture, Path(directory), None, production_vector_snapshot=args.model,
                              keyword_trial=lambda passages, search, verify: {
                                  "rows": run_cases(passages, manifest["cases"], search, verify)})
        report["suites"][manifest["suite"]] = {**result, "fixtureSha256": sha256(data).hexdigest(),
                                              "repoDocumentSha256": digests, "summary": summarize(result["rows"])}
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
        output.write("\n")
    for suite, results in report["suites"].items():
        print(suite, json.dumps({split: {form: {
            "weak": values["weakNonempty"],
            **{arm: [stats["complete"], stats["answerable"], stats["noAnswerPassages"], stats["changedNonemptyQueries"]]
               for arm, stats in values["arms"].items()}} for form, values in forms.items()}
                                for split, forms in results["summary"].items()}, ensure_ascii=False))


if __name__ == "__main__":
    main()
