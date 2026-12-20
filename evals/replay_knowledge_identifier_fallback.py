"""Check identifier priority within the existing single-term fallback."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.schemas.retrieval import normalized
from app.services.knowledge import fallback_term_candidate


IDENTIFIER = re.compile(r"[A-Z][A-Z0-9_]{2,}|[A-Za-z_][A-Za-z0-9_]*_[A-Za-z0-9_]+")
CAMEL_CASE = re.compile(r"[a-z][A-Z]")


def identifiers(query):
    tokens = (word.strip(chr(96) + "'\"?!。！") for word in query.split())
    return {normalized(word) for word in tokens
            if (IDENTIFIER.fullmatch(word) or CAMEL_CASE.search(word)) and fallback_term_candidate(normalized(word))}


def compare_search(search, query, scope):
    current = search(query, True, source=scope)
    terms = identifiers(query)
    if current["retrieval"]["mode"] != "single_term" or not terms or current["retrieval"]["term"] in terms:
        return current, current

    # Narrowing the term list cannot add a multi-term hit after the full list already tried it.
    # Reuse the selection cap and the scoped query.
    with (patch("app.services.knowledge_keyword_search.fallback_term_candidate", side_effect=terms.__contains__),
          patch("app.api.knowledge.fallback_term_candidate", side_effect=terms.__contains__)):
        preferred = search(query, True, source=scope)
    if preferred["retrieval"]["mode"] == "single_term":
        return current, preferred
    assert preferred["retrieval"]["mode"] == "empty"
    return current, current


def replay(queries, search, verify):
    stats = Counter(queries=len(queries), changed=0, claimsGained=0, claimsLost=0)
    changed = []
    for turn, query, claims, scope in queries:
        current, preferred = compare_search(search, query, scope)
        stats["baselineSingleTerm"] += current["retrieval"]["mode"] == "single_term"
        if current == preferred:
            continue
        for response in (current, preferred):
            for hit in response["matches"]:
                verify(hit)
                assert all(hit[field] == value for field, value in scope.items())
        before = {index for index, claim in enumerate(claims) if any(supports(claim, hit) for hit in current["matches"])}
        after = {index for index, claim in enumerate(claims) if any(supports(claim, hit) for hit in preferred["matches"])}
        stats["changed"] += 1
        stats["claimsGained"] += len(after - before)
        stats["claimsLost"] += len(before - after)
        changed.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope,
                        "oldTerm": current["retrieval"]["term"], "newTerm": preferred["retrieval"]["term"],
                        "oldClaims": sorted(before), "newClaims": sorted(after)})
    return {**stats, "changedQueries": changed}


def synthetic_trial(_, search, verify):
    scope = {"source_product": "go", "source_release": "1.25"}
    cases = [
        ("identifier_outranks_single_generic_hit", "OpenShardLease schedule", "openshardlease"),
        ("no_in_scope_identifier_keeps_candidate", "OlderOnlyLease schedule", "schedule"),
        ("over_cap_identifier_keeps_candidate", "ScanTicketState schedule", "schedule"),
    ]
    results = []
    for name, query, expected in cases:
        current, preferred = compare_search(search, query, scope)
        assert current["retrieval"]["term"] == "schedule" and preferred["retrieval"]["term"] == expected
        assert preferred["source_scope"] == {**scope, "status": "present"}
        for hit in current["matches"] + preferred["matches"]:
            verify(hit)
            assert hit["source_release"] == "1.25"
        results.append({"control": name, "originalTerm": "schedule", "preferredTerm": expected,
                        "originalFiles": [hit["filename"] for hit in current["matches"]],
                        "preferredFiles": [hit["filename"] for hit in preferred["matches"]]})
    return {"cases": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, queries, manifest_sha, fingerprints = load_corpus_and_queries(args)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}):
        with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify: {
                name: replay(rows, search, verify) for name, rows in queries.items()})
        documents = {"schedule.md": "The rotation schedule applies on Fridays.",
                     "lease-api.md": "OpenShardLease returns the lease ID.",
                     "lease-example.md": "Use OpenShardLease for a single shard.",
                     "old-release.md": "OlderOnlyLease waited seven seconds."}
        documents.update({f"scanner-{index}.md": f"ScanTicketState returned item {index}." for index in range(4)})
        labels = {name: {"source_product": "go", "source_release": "1.24" if name == "old-release.md" else "1.25"}
                  for name in documents}
        control = {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}
        result["synthetic"] = {}
        for combined in ("0", "1"):
            with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": combined}),
                  patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)), TemporaryDirectory() as temp):
                result["synthetic"][combined] = evaluate(control, Path(temp), None, keyword_trial=synthetic_trial)
    result.update(externalCalls=0, manifestSha256=manifest_sha, fingerprints=fingerprints)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: result[name] for name in queries}))


if __name__ == "__main__":
    main()
