"""Measure the deployed literal filter on a dense 12,000-passage Knowledge library."""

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

from sqlalchemy import or_

from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.models.knowledge import KnowledgeChunk, KnowledgeVersion


EDITION = {"source_product": "postgresql", "source_release": "17"}
SCENARIOS = {
    "missing_literal": (["Bridgequartz"], {}, 0),
    "filename_literal": (["ridgequartz"], EDITION, 3),
    "body_with_filename": (["ridgequartz", "LATCH_LIMIT"], EDITION, 1),
    "wrapped_phrase": (["ridgequartz", "Window Azure"], EDITION, 1),
    "common_literal": (["recovery"], EDITION, 3),
}


def fixture():
    documents, labels = {}, {}
    for release in ("16", "17"):
        for index in range(50):
            name = "ridgequartz" if index == 0 else f"ridgequartzbackup-{index:02}"
            filename = f"postgresql-{release}-{name}.md"
            chapters = []
            for number in range(120):
                marker = "\nLATCH_LIMIT activates Window\nAzure." if index == 0 and number == 119 else ""
                text = "Flow recovery retained the operator journal and verified the maintenance marker. " * 12
                chapters.append(f"## Entry {number}\n{text}{marker}")
            documents[filename] = "\n\n".join(chapters)
            labels[filename] = {**EDITION, "source_release": release}
    return {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}


def original_literal_requirement(_, pattern):
    return or_(KnowledgeChunk.search_text.regexp_match(pattern), KnowledgeVersion.search_name.regexp_match(pattern))


def trial(passages, search, verify, compare_prefilter):
    assert len(passages) == 12_000
    report = {}
    arms = ("original", "prefilter", "prefilter", "original") if compare_prefilter else ("prefilter",)
    repeats = 6 if compare_prefilter else 12
    for mode in ("0", "1"):
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": mode}):
            first = {}
            measurements = defaultdict(list)
            for arm in arms:
                override = (patch("app.services.knowledge_source_scope.literal_requirement", original_literal_requirement)
                            if arm == "original" else nullcontext())
                with override:
                    for name, (terms, scope, expected) in SCENARIOS.items():
                        options = {"source": scope, "required_terms": terms, "language_hints": True}
                        baseline = search("flow recovery", True, **options)
                        assert len(baseline["matches"]) == expected and baseline == first.setdefault(name, baseline)
                        for hit in baseline["matches"]:
                            verify(hit)
                            assert all(hit.get(key) == value for key, value in scope.items())
                            if "ridgequartz" in terms:
                                assert hit["filename"] == "postgresql-17-ridgequartz.md"
                        for _ in range(repeats):
                            start = perf_counter()
                            actual = search("flow recovery", True, **options)
                            measurements[name, arm].append((perf_counter() - start) * 1000)
                            assert actual == baseline
            report[mode] = {name: {arm: {"medianMs": round(median(samples), 3), "maxMs": round(max(samples), 3)}
                                   for (scenario, arm), samples in measurements.items() if scenario == name} for name in SCENARIOS}
    return {"measurements": report, "repeatsPerArm": 12, "scopedPassages": 6_000, "identicalResponses": compare_prefilter}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--compare-prefilter", action="store_true")
    args = parser.parse_args()
    data = fixture()
    with (TemporaryDirectory() as root, patch("app.api.knowledge.uuid4", side_effect=document_ids(data["documents"])),
          patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"})):
        report = evaluate(data, Path(root), None, keyword_trial=lambda passages, search, verify:
                          trial(passages, search, verify, args.compare_prefilter))
    report["externalCalls"] = 0
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
