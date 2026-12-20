"""Replay keyword search with pure navigation removed before and after ranking."""

import argparse
from collections import Counter, defaultdict
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from sqlalchemy import tuple_

from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids, heldout_searches
from replay_knowledge_keyword_rank import load_replay_inputs
from replay_knowledge_short_queries import rated

from app.models.knowledge import KnowledgeChunk
from app.services import knowledge_keyword_search as ranking
from app.services.knowledge_navigation import page_navigation


ARMS = ("original", "after_ranking", "before_ranking")


@contextmanager
def omit_navigation_before_ranking(navigation):
    keys = [(hit["document_id"], hit["version"], hit["chunk"]) for hit in navigation]
    current_chunks = ranking.current_chunks
    chunk = KnowledgeChunk

    def without_navigation(statement, scope):
        return current_chunks(statement, scope).where(tuple_(chunk.document_id, chunk.version, chunk.number).not_in(keys))

    # Patch only the isolated evaluation's existing scoped candidate scan.
    with patch.object(ranking, "current_chunks", without_navigation if keys else current_chunks):
        yield


def hit_reference(hit):
    return {key: hit[key] for key in ("filename", "start_line", "end_line", "citation_id")}


def outcomes(original, before):
    after = {**original, "matches": [hit for hit in original["matches"] if not page_navigation(hit)]}
    if not after["matches"]:
        after["retrieval"] = {"mode": "empty"}
    return dict(zip(ARMS, (original, after, before), strict=True))


def replay(rows, cases, navigation, search, verify, baseline_check):
    cases = {case["id"]: case for case in cases}
    coverage = {arm: defaultdict(set) for arm in ARMS}
    totals = {arm: Counter() for arm in ARMS}
    findings = []
    for row in rows:
        case = cases[row["id"]]
        query, scope = row["query"], row["scope"]
        key = case["id"], row["arm"]
        original = search(query, True, source=scope, language_hints=True)
        baseline_check(row, original, rated(original, case["claims"], verify))
        with omit_navigation_before_ranking(navigation):
            before = search(query, True, source=scope, language_hints=True)
        assert before.get("source_scope") == original.get("source_scope")
        results = outcomes(original, before)
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}):
            enabled = search(query, True, source=scope, language_hints=True)
        assert enabled == results["after_ranking"], query
        hits_by_arm = {}
        for arm, result in results.items():
            hits = result["matches"]
            assert all(all(hit[field] == value for field, value in scope.items()) for hit in hits)
            score = rated(result, case["claims"], verify)
            coverage[arm][key].update(score["claimRanks"])
            totals[arm].update({"passages": len(hits), "bodyBytes": sum(len(hit["text"].encode()) for hit in hits),
                                "navigationPassages": sum(bool(page_navigation(hit)) for hit in hits),
                                "unanswerableQueriesWithCandidates": int(bool(hits) and not case["claims"]),
                                "unanswerableCandidates": 0 if case["claims"] else len(hits)})
            hits_by_arm[arm] = {"mode": score["mode"], "passages": [hit_reference(hit) for hit in hits],
                                "facts": list(score["claimRanks"])}
        assert not any(page_navigation(hit) for hit in before["matches"])
        if original != before:
            findings.append({"id": case["id"], "archiveArm": row["arm"], "query": query, "scope": scope, "arms": hits_by_arm})
    initial = coverage["original"]
    summary = {arm: {**totals[arm], "facts": sum(map(len, facts.values())),
                     "lostFacts": sum(len(found - facts[key]) for key, found in initial.items()),
                     "addedFacts": sum(len(found - initial[key]) for key, found in facts.items())}
               for arm, facts in coverage.items()}
    return {"queries": len(rows), "verifiedOptionalFilterQueries": len(rows),
            "trackedFacts": sum(len(cases[case]["claims"]) for case, _ in initial),
            "summary": summary, "changedQueries": findings}


def frozen_trials(passages, search, verify, development, holdout, dev_rows, heldout_plan):
    navigation = [hit for hit in passages if page_navigation(hit)]
    for hit in navigation:
        verify(hit)

    def check_development(row, _response, score):
        assert json.loads(json.dumps(score)) == row["results"]["optimized"]

    def check_holdout(row, response, _score):
        case, = [case for case in heldout_plan["cases"] if case["id"] == row["id"]]
        expected, = [item["baseline"] for item in case["searches"] if item["args"]["query"] == row["query"] and item["scope"] == row["scope"]]
        assert response["matches"] == expected

    return {"excludedNavigation": [hit_reference(hit) for hit in navigation],
            "development": replay(dev_rows, development["manifest"]["cases"], navigation, search, verify, check_development),
            "holdout": replay(list(heldout_searches(holdout)), holdout["manifest"]["cases"], navigation, search, verify, check_holdout)}


def synthetic_trial(passages, search, verify):
    unwanted = [hit for hit in passages if page_navigation(hit)]
    assert len(unwanted) == 3
    scope = {"source_product": "postgresql", "source_release": "17"}
    original = search("dispatch queue", True, source=scope)
    assert {hit["citation_id"] for hit in original["matches"]} == {hit["citation_id"] for hit in unwanted}
    with omit_navigation_before_ranking(unwanted):
        replacement = search("dispatch queue", True, source=scope)
        assert [hit["filename"] for hit in replacement["matches"]] == ["procedure.md"]
        assert replacement["source_scope"] == {**scope, "status": "present"}
        older = search("dispatch queue", True, source={**scope, "source_release": "16"})
        assert [hit["filename"] for hit in older["matches"]] == ["older.md"]
        mixed = search("retry window", True, source=scope)
        assert [hit["filename"] for hit in mixed["matches"]] == ["mixed.md"]
        # Dropped navigation remains a valid source and is excluded only from the ranking scan.
        for hit in [*unwanted, *replacement["matches"], *older["matches"], *mixed["matches"]]:
            verify(hit)
    return {"controls": ["eligible_body_refills_top_three", "release_boundary_preserved", "header_with_prose_preserved",
                         "omitted_sources_remain_readable"]}


def run_synthetic(directory):
    def header(name, title="Dispatch queue"):
        return f"# {name}\n\nSource: https://example.test/{name}\n\n| {title}\n| Prev | Up | Manual | Home | Next\n"

    documents = {f"navigation-{i}.md": header(f"navigation-{i}") for i in range(3)}
    documents.update({"procedure.md": "The dispatch window is limited. The queue retains state.",
                      "older.md": "The dispatch queue uses a different setting.",
                      "mixed.md": header("mixed", "Worker manual") + "The retry window persists across restarts."})
    labels = {name: {"source_product": "postgresql", "source_release": "16" if name == "older.md" else "17"}
              for name in documents}
    fixture = {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}
    with patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)):
        return evaluate(fixture, directory, None, keyword_trial=synthetic_trial)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("development", "holdout", "snapshot", "ranking", "holdout_plan", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    development, fixture, dev_hash = load_replay_inputs(args.development, args.snapshot)
    holdout, same_fixture, holdout_hash = load_replay_inputs(args.holdout, args.snapshot)
    assert fixture == same_fixture
    ordering = args.ranking.read_bytes()
    rank_report = json.loads(ordering)
    assert rank_report["independentSha256"] == dev_hash
    plan = args.holdout_plan.read_bytes()
    holdout_plan = json.loads(plan)
    assert holdout_plan["archiveSha256"] == holdout_hash
    assert holdout_plan["manifestSha256"] == sha256((args.snapshot / "manifest.json").read_bytes()).hexdigest()
    assert len(rank_report["independent"]["rows"]) == 32 and len(list(heldout_searches(holdout))) == 16
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "0"}):
        with TemporaryDirectory() as tmp, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = evaluate(fixture, Path(tmp), None, keyword_trial=lambda passages, search, verify: frozen_trials(
                passages, search, verify, development, holdout, rank_report["independent"]["rows"], holdout_plan))
        with TemporaryDirectory() as tmp:
            result["synthetic"] = run_synthetic(Path(tmp))
    result.update(externalCalls=0, fingerprints={"developmentTrace": dev_hash, "holdoutTrace": holdout_hash,
                  "ranking": sha256(ordering).hexdigest(), "holdoutPlan": sha256(plan).hexdigest()})
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({split: result[split]["summary"] for split in ("development", "holdout")}))


if __name__ == "__main__":
    main()
