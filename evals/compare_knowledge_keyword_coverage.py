"""Compare a multi-term keyword fallback with the current Knowledge search."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from compare_knowledge_retrieval import FIXTURE, conflict_corpora, evaluate, matching_rank, project_hit
from app.schemas.retrieval import normalized
from app.services.knowledge import CJK_LITERAL, HYPHENATED_WORDS, document_query, fallback_term_candidate


AGENT_REPORT = FIXTURE.parent.parent / "results/asterism-knowledge-conflict-rewrite-agent-2026-11-14.json"
LIMIT = 3
MIN_MATCHES = 2


def coverage_terms(query):
    _, terms = document_query(normalized(query))
    return [term for term in terms if fallback_term_candidate(term)]


def keyword_coverage(query, passages):
    """Count distinct literal query terms in passage text, using the existing soft-break rules."""
    terms = coverage_terms(query)
    ranked = []
    for hit in passages:
        text = normalized(hit["text"])
        joined = text.replace("\n\n", " ").replace("\n", "")
        direct = [term for term in terms if term in text]
        soft = [
            term for term in terms if term not in direct
            and ((CJK_LITERAL.fullmatch(term) and term in joined)
                 or (HYPHENATED_WORDS.fullmatch(term) and term.replace("-", " ") in text))
        ]
        if len(direct) + len(soft) >= MIN_MATCHES:
            ranked.append((hit, direct, soft))
    ranked.sort(key=lambda item: (
        -len(item[1]) - len(item[2]), -len(item[1]), item[0]["filename"], item[0]["chunk"], item[0]["document_id"],
    ))
    return ranked[:LIMIT]


def compare_queries(cases, passages, search, verify_hit):
    rows = []
    for row in cases:
        control = search(row["query"], True)
        mode = control.get("retrieval", {}).get("mode")
        ranked = keyword_coverage(row["query"], passages) if mode in ("empty", "single_term") else []
        variants = {
            "current": (control["matches"], mode),
            "keyword_coverage": ([item[0] for item in ranked], "multi_term_coverage") if ranked else (control["matches"], mode),
        }
        arms = {}
        for arm, (hits, retrieval_mode) in variants.items():
            for hit in hits:
                verify_hit(hit)
            target_ranks = [matching_rank({"target": target}, hits) for target in row["targets"]]
            arms[arm] = {
                "mode": retrieval_mode, "target_ranks": target_ranks,
                "other_passages": len(hits) - sum(position is not None for position in target_ranks),
                "hits": [project_hit(hit) | {"text": hit["text"]} for hit in hits],
            }
        for hit, (_, direct, soft) in zip(arms["keyword_coverage"]["hits"], ranked):
            hit["literal_terms"] = direct
            hit["soft_terms"] = soft
        rows.append({"id": row["id"], "group": row["group"], "query": row["query"], "targets": row["targets"],
                     "http_status": control.get("http_status", 200), "arms": arms})

    summary = {}
    for arm in ("current", "keyword_coverage"):
        answerable = [row["arms"][arm] for row in rows if row["targets"]]
        no_answer = [row["arms"][arm] for row in rows if not row["targets"]]
        summary[arm] = {
            "answerable_queries": len(answerable),
            "fully_covered_queries": sum(all(item["target_ranks"]) for item in answerable),
            "target_passages": sum(sum(position is not None for position in item["target_ranks"]) for item in answerable),
            "non_target_passages_on_answerable_queries": sum(item["other_passages"] for item in answerable),
            "no_answer_queries": len(no_answer),
            "no_answer_queries_with_candidates": sum(bool(item["hits"]) for item in no_answer),
            "candidates_on_no_answer_queries": sum(len(item["hits"]) for item in no_answer),
        }
    return {"summary": summary, "cases": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    fixture_bytes = FIXTURE.read_bytes()
    fixture = json.loads(fixture_bytes)
    agent_bytes = AGENT_REPORT.read_bytes()
    agent = json.loads(agent_bytes)
    baseline, corpora, provenance = conflict_corpora(fixture)
    if (agent["state"] != "complete" or not agent["synthetic"] or agent["evidence"]["backgroundSha256"] != sha256(fixture_bytes).hexdigest()
            or agent["evidence"]["fixtureSha256"] != baseline["evidence"]["fixtureSha256"]
            or agent["evidence"]["distractorsSha256"] != provenance["distractors_sha256"]):
        raise ValueError("Unexpected archived agent experiment")

    conflict_cases = []
    target_cases = {row["questionId"]: row for row in baseline["cases"]}
    if {row["questionId"] for row in agent["cases"]} != set(target_cases) or len(agent["cases"]) != len(target_cases):
        raise ValueError("The Agent report must contain one rewrite per conflict question")
    for row in agent["cases"]:
        first, rewrite = row["searches"]
        original = target_cases[row["questionId"]]
        if not row["rewriteFollowed"] or first["status"] != "empty" or first["query"] != original["searchQuery"]:
            raise ValueError(f"Invalid archived rewrite: {row['questionId']}")
        conflict_cases.append({
            "id": row["questionId"], "group": "conflict", "query": rewrite["query"],
            "targets": [(hit["filename"], hit["section"], hit["expectedQuote"]) for hit in original["passages"]],
        })
    _, docs, old = corpora[-1]
    conflict_fixture = {"documents": docs, "old_versions": old, "cases": []}
    baseline_cases = [{**row, "targets": [row["target"]] if row["target"] else []} for row in fixture["cases"]]
    with TemporaryDirectory() as temporary:
        directory = Path(temporary)
        report = {}
        for name, data, cases in (("agent_rewrites", conflict_fixture, conflict_cases), ("expanded_baseline", fixture, baseline_cases)):
            isolated = directory / name
            isolated.mkdir()
            report[name] = evaluate(data, isolated, None, keyword_trial=lambda *args: compare_queries(cases, *args))
    if report["agent_rewrites"]["current_passages"] != agent["corpus"]["currentPassages"]:
        raise ValueError("The replay did not reproduce the archived Knowledge corpus")
    output = {"synthetic": True, "external_calls": 0, "policy": {"min_terms": MIN_MATCHES, "limit": LIMIT},
              "fixture_sha256": sha256(fixture_bytes).hexdigest(), "agent_sha256": sha256(agent_bytes).hexdigest(),
              **provenance, **report}
    if args.output:
        args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({name: row["summary"] for name, row in report.items()}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
