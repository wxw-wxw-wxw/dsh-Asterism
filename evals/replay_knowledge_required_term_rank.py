"""Test whether a mandatory project label should also count as ranking evidence."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.schemas.retrieval import normalized
from app.services.knowledge import document_query, fallback_term_candidate


ARMS = ("current", "omit_repeated_filter", "rank_focused_terms", "reserve_focused_candidate")


def fixture_and_cases(holdout=False):
    documents = {f"ridgeglass-general-{n}.txt": "The recovery queue is monitored during shift handover." for n in range(24)}
    documents.update({f"ridgeglass-noise-{n}.txt": "Ridgeglass alarm entries identify the on-call shift." for n in range(5)})
    documents.update({f"ridgeglass-notice-{n}.txt": "The notice appears in the operational index." for n in range(6)})
    facts = {
        "ridgeglass-queue.txt": "The recovery queue raises the alarm when it holds forty tasks.",
        "ridgeglass-approval.txt": "Ridgeglass notice approval stamp is RX-217.",
        "rainstone-ops.txt": "The timeout and approval are recorded together. Rainstone audit tag is RX-304.",
        "rainstone-label.txt": "Rainstone West uses cabinet 78 for the audit copy.",
    }
    documents.update(facts)
    documents["ridgeglassbackup.txt"] = "RidgeglassBackup recovery queue alarm threshold is one task."

    def case(name, q, literals, filename=None):
        return name, q, literals, [{"file": filename, "contains": facts[filename]}] if filename else []

    cases = [
        case("label-repetition", "Ridgeglass recovery queue alarm 触发条件", ["Ridgeglass"], "ridgeglass-queue.txt"),
        case("missing-alarm-setting", "Ridgeglass alarm battery coverage 线上配置", ["Ridgeglass"]),
        case("name-is-useful-context", "Ridgeglass notice watermark 运行编号", ["Ridgeglass"], "ridgeglass-approval.txt"),
        case("leave-exact-alone", "Rainstone audit tag", ["Rainstone"], "rainstone-ops.txt"),
        case("not-repeated", "timeout approval 记录位置", ["Rainstone"], "rainstone-ops.txt"),
        case("phrase-is-not-a-repeated-token", "Rainstone West cabinet 副本", ["Rainstone West"], "rainstone-label.txt"),
        case("no-such-project", "Ridgeglassback recovery queue alarm", ["Ridgeglassback"]),
        case("keep-the-only-nonfilter-word", "Ridgeglass approval", ["Ridgeglass"], "ridgeglass-approval.txt"),
    ]
    if holdout:
        documents.update({f"latch_limit-generic-{n}.txt":
                          "Repeat transport backoff is discussed in the network examples." for n in range(24)})
        documents.update({f"silvervein-generic-{n}.txt":
                          "Queue spill is observed during handover." for n in range(24)})
        documents.update({f"silvervein-noise-{n}.txt":
                          "Silvervein logs list the on-call rotation." for n in range(5)})
        extra = {
            "latch_limit-manual.txt": "LATCH_LIMIT restricts transport to six restarts.",
            "silvervein-spill.txt": "Queue spill sends logs to the secondary partition at 120 items.",
        }
        documents.update(extra)
        facts.update(extra)
        cases += [
            case("holdout-key-needed-in-body", "LATCH_LIMIT repeat transport backoff 上限", ["LATCH_LIMIT"], "latch_limit-manual.txt"),
            case("holdout-label-noise", "Silvervein queue spill logs 阈值", ["Silvervein"], "silvervein-spill.txt"),
            case("holdout-missing-region", "Silvervein logs upstream region 部署地", ["Silvervein"]),
        ]
    return {"documents": documents, "old_versions": {}, "cases": []}, cases


def project(query, literals, search):
    args = {"required_terms": literals}
    baseline = search(query, True, **args)
    old = baseline["matches"]
    mandatory = {normalized(term) for term in literals}
    raw_tokens = query.split()
    pruned = [token for token in raw_tokens if normalized(token) not in mandatory]
    scoring_words = tuple(term for term in document_query(normalized(" ".join(pruned)))[1] if fallback_term_candidate(term))
    if len(pruned) == len(raw_tokens) or len(scoring_words) < 2 or baseline["retrieval"]["mode"] == "exact":
        return dict.fromkeys(ARMS, old)
    rewrite = search(" ".join(pruned), True, **args)["matches"]
    reordered = old
    reserve = old
    if (baseline["retrieval"]["mode"] == "multi_term_coverage" and len(old) == 3
            and not baseline["retrieval"].get("heading_citation_id")):
        with patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", 32):
            wide = search(query, True, **args)["matches"]
        assert wide[:len(old)] == old
        def score(hit):
            body = normalized(hit["text"])
            return sum(word in body for word in scoring_words)

        reordered = sorted(wide, key=score, reverse=True)[:3]
        if score(reordered[0]) > max(map(score, old)):
            reserve = [*old[:2], reordered[0]]
    return {"current": old, "omit_repeated_filter": rewrite, "rank_focused_terms": reordered,
            "reserve_focused_candidate": reserve}


def trial(cases, search, verify):
    results = {}
    for mode in ("0", "1"):
        totals = {arm: Counter() for arm in ARMS}
        rows = []
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": mode}):
            for name, query, required, claims in cases:
                output = {}
                for arm, hits in project(query, required, search).items():
                    for hit in hits:
                        verify(hit)
                    hit_facts = [sum(supports(claim, hit) for claim in claims) for hit in hits]
                    found = sum(any(supports(claim, hit) for hit in hits) for claim in claims)
                    totals[arm].update(facts=found, rank1=int(bool(hit_facts and hit_facts[0])),
                                       negativePassages=0 if claims else len(hits), passages=len(hits))
                    output[arm] = {"facts": found, "hits": [hit["filename"] for hit in hits]}
                rows.append({"id": name, "query": query, "required": required, "expected": len(claims), "arms": output})
        results[mode] = {"totals": totals, "rows": rows}
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--holdout", action="store_true")
    args = parser.parse_args()
    fixture, cases = fixture_and_cases(args.holdout)
    with TemporaryDirectory() as root, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
        result = evaluate(fixture, Path(root), None, keyword_trial=lambda _, search, verify: trial(cases, search, verify))
    result["externalCalls"] = 0
    if args.holdout:
        result["holdoutCases"] = 3
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({mode: result[mode]["totals"] for mode in ("0", "1")}))


if __name__ == "__main__":
    main()
