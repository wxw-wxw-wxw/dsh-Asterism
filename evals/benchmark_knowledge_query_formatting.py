"""Measure the cost of formatted keyword lookup in the existing 12,000-passage fixture."""

import argparse
from collections import defaultdict
from contextlib import nullcontext
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from benchmark_knowledge_required_terms import EDITION, fixture
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_keyword_route_parity import baseline_route, narrow_route, zero_eligible_route


SCENARIOS = {
    "ordinary": ("flow recovery retained", {}, None),
    "comma": ("flow, recovery, retained", {}, None),
    "inline": ("`flow recovery retained`", {}, None),
    "individually_wrapped": ("`flow` `recovery` `retained`", {}, None),
    "wrapped_missing": ("`bridgequartzmissing` `unpublishedsource`", {}, None),
    "wrapped_scoped_literal": ("`flow` `recovery` `LATCH_LIMIT`", EDITION, ["ridgequartz", "LATCH_LIMIT"]),
}


def trial(passages, search, verify, route_candidate):
    assert len(passages) == 12_000
    compare_routes = route_candidate is not None
    report = {}
    for setting in ("1",) if compare_routes else ("0", "1"):
        results, elapsed = {}, defaultdict(list)
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
            for enabled in (False, True, True, False):
                if compare_routes:
                    override = patch("app.api.knowledge.needs_combined_keyword_search",
                                     side_effect=route_candidate if enabled else baseline_route)
                else:
                    override = (nullcontext() if enabled else patch("app.api.knowledge.plain_keyword_query", return_value=None))
                with override:
                    for name, (query, source, terms) in SCENARIOS.items():
                        key = name, enabled
                        options = {"source": source, "required_terms": terms}
                        expected = search(query, True, **options)
                        assert expected == results.setdefault(key, expected)
                        for hit in expected["matches"]:
                            verify(hit)
                            assert all(hit.get(field) == value for field, value in source.items())
                        for _ in range(5):
                            start = perf_counter()
                            response = search(query, True, **options)
                            elapsed[key].append((perf_counter() - start) * 1000)
                            assert response == expected
        report[setting] = {}
        for name in SCENARIOS:
            report[setting][name] = {}
            arms = ("combined_original", "combined_narrow") if compare_routes else ("literal", "formatting")
            for enabled, arm in enumerate(arms):
                result, samples = results[name, enabled], elapsed[name, enabled]
                report[setting][name][arm] = {
                    "medianMs": round(median(samples), 3), "maxMs": round(max(samples), 3), "repetitions": len(samples),
                    "mode": result["retrieval"]["mode"], "matches": len(result["matches"]),
                }
            if compare_routes:
                assert results[name, False] == results[name, True]
        assert results["ordinary", False] == results["ordinary", True]
        assert not results["wrapped_missing", True]["matches"]
        assert results["wrapped_scoped_literal", True]["matches"][0]["filename"] == "postgresql-17-ridgequartz.md"
    return {"measurements": report, "identicalResponsesAcrossRoutes": compare_routes,
            "routeCandidate": route_candidate.__name__ if compare_routes else None, "externalCalls": 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--compare-routes", action="store_true")
    parser.add_argument("--zero-eligible", action="store_true")
    args = parser.parse_args()
    route_candidate = (zero_eligible_route if args.zero_eligible else narrow_route) if args.compare_routes else None
    data = fixture()
    with (TemporaryDirectory() as root, patch("app.api.knowledge.uuid4", side_effect=document_ids(data["documents"])),
          patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"})):
        report = evaluate(data, Path(root), None, keyword_trial=lambda passages, search, verify:
                          trial(passages, search, verify, route_candidate))
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["measurements"]))


if __name__ == "__main__":
    main()
