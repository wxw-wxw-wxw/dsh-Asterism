"""Replay repeated passages only when DSH already delivered the full prior text."""

import argparse
from collections import Counter, defaultdict, deque
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


ARMS = ("current", "omit_seen", "refill_seen")


def passage_identity(hit):
    return (hit["filename"], hit["version"], hit["chunk"], hit.get("source_product"), hit.get("source_release"),
            sha256(hit["text"].encode()).hexdigest())


def indexed_calls(report):
    queues = defaultdict(deque)
    delivered = {}
    for turn in report["results"]:
        knowledge_ids = {call["id"] for step in turn["steps"] for call in step.get("calls", ()) if call["name"] == "knowledge_search"}
        for receipt in turn["results"]:
            if receipt["id"] not in knowledge_ids or receipt["error"]:
                continue
            try:
                payload = json.loads(receipt["text"])
            except (TypeError, ValueError):
                continue
            if payload.get("status") == "ok" and not payload.get("truncated"):
                delivered[(turn["id"], turn["arm"], receipt["id"])] = {
                    passage_identity(hit) for hit in payload.get("data", {}).get("matches", ())}
        for step in turn["steps"]:
            for call in step.get("calls", ()):
                query = call.get("args", {}).get("query")
                if call["id"] in knowledge_ids and isinstance(query, str):
                    queues[(turn["id"], turn["arm"], query.strip())].append((call["id"], set(step["receivedResults"])))
    return queues, delivered


def replay(rows, trace, search, verify):
    queues, delivered = indexed_calls(trace)
    seen = {}
    coverage = {arm: defaultdict(set) for arm in ARMS}
    totals = {arm: Counter() for arm in ARMS}
    changes = []
    repeated_queries = 0
    unmatched = []
    for turn, query, claims, scope in rows:
        queue = queues[(*turn, query.strip())]
        call, readable = queue.popleft() if queue else (None, set())
        if call is None:
            unmatched.append({"id": turn[0], "arm": turn[1], "query": query})
        response = search(query, True, source=scope, language_hints=True)
        base = response["matches"]
        scope_key = tuple(sorted(scope.items()))
        prior = set().union(*(seen.get((*turn, identifier, scope_key), set()) for identifier in readable))
        unseen = [hit for hit in base if passage_identity(hit) not in prior]
        selection = unseen
        if len(unseen) < len(base):
            repeated_queries += 1
            excluded = prior | {passage_identity(hit) for hit in base}
            with (patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", 12),
                  patch("app.api.knowledge.PROMPT_SEARCH_LIMIT", 12)):
                wide = search(query, True, source=scope, language_hints=True)["matches"]
            selection = (unseen + [hit for hit in wide if passage_identity(hit) not in excluded])[:len(base)]
        if call:
            seen[(*turn, call, scope_key)] = delivered.get((*turn, call), set()) & {passage_identity(hit) for hit in base}
        outcomes = {}
        for arm, hits in (("current", base), ("omit_seen", unseen), ("refill_seen", selection)):
            assert len(hits) <= len(base) and len({hit["citation_id"] for hit in hits}) == len(hits)
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            facts = {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
            coverage[arm][turn].update(facts)
            totals[arm].update(passages=len(hits), bodyBytes=sum(len(hit["text"].encode()) for hit in hits),
                               negativePassages=0 if claims else len(hits),
                               negativeNew=0 if claims else sum(hit not in base for hit in hits))
            outcomes[arm] = {"facts": sorted(facts), "references": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
        if len(unseen) < len(base):
            changes.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope, "arms": outcomes})
    return {"queries": len(rows), "unmatchedRequests": unmatched, "queriesWithRepeatedText": repeated_queries, "changes": changes,
            "arms": {arm: {**totals[arm], "factsFound": sum(map(len, coverage[arm].values())),
                           "factsLost": sum(len(claims - coverage[arm][turn]) for turn, claims in coverage["current"].items())}
                     for arm in ARMS}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    traces = {name: json.loads(getattr(args, name).read_bytes()) for name in groups}
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify: {
            name: replay(rows, traces[name], search, verify) for name, rows in groups.items()})
    report.update(manifestSha256=manifest_hash, fingerprints=fingerprints, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: report[name]["arms"] for name in groups}))


if __name__ == "__main__":
    main()
