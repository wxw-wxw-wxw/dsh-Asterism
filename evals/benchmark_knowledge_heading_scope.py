"""Measure selected-edition heading lookup on 10,000 densely matching passages."""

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

from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


FILES_PER_PRODUCT = 40
SECTIONS_PER_FILE = 125
CASES = {
    "postgresql_title": ("Recovery Order", {"source_product": "postgresql", "source_release": "17"}, "12.2. Recovery Order"),
    "postgresql_ordinary": ("Deployment accounts", {"source_product": "postgresql", "source_release": "17"}, None),
    "go_symbol": ("RotateLatch", {"source_product": "go", "source_release": "1.25"}, "func RotateLatch"),
}


def fixture():
    documents, labels = {}, {}
    for product, release, body, expected in (
        ("postgresql", "17", "Recovery Order and Deployment accounts in the synthetic reference. ", "12.2. Recovery Order"),
        ("go", "1.25", "RotateLatch appears as an exported function in the synthetic examples. ", "func RotateLatch"),
    ):
        for file in range(FILES_PER_PRODUCT):
            filename = f"{product}-{release}-scale-{file:02}.md"
            chapters = []
            for section in range(SECTIONS_PER_FILE):
                title = expected if file == 0 and section == SECTIONS_PER_FILE - 1 else f"Example {section}"
                chapters.append(f"## {title}\n{body * 9}")
            documents[filename] = "\n\n".join(chapters)
            labels[filename] = {"source_product": product, "source_release": release}
    return {"documents": documents, "old_versions": {}, "cases": [], "source_labels": labels}


def trial(passages, search, verify):
    assert len(passages) == 2 * FILES_PER_PRODUCT * SECTIONS_PER_FILE
    stats = {}
    for combined in ("0", "1"):
        measure = defaultdict(list)
        seen = {}
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": combined}):
            for headings in (False, True, True, False):
                go = nullcontext() if headings else patch("app.api.knowledge.scoped_go_symbol_heading", return_value=None)
                section = nullcontext() if headings else patch("app.api.knowledge.scoped_section_heading", return_value=None)
                with go, section:
                    for name, (query, scope, expected) in CASES.items():
                        baseline = search(query, True, source=scope)
                        assert len(baseline["matches"]) == 3 and baseline["retrieval"] == {"mode": "exact"}
                        assert (baseline["matches"][0]["section"] == expected) == (headings and expected is not None)
                        if name in seen and not expected:
                            assert baseline == seen[name]
                        seen[name] = baseline
                        for hit in baseline["matches"]:
                            verify(hit)
                            assert all(hit.get(key) == value for key, value in scope.items())
                        for _ in range(6):
                            start = perf_counter()
                            actual = search(query, True, source=scope)
                            measure[name, headings].append((perf_counter() - start) * 1000)
                            assert actual == baseline
        stats[combined] = {name: {"withoutHeadingMedianMs": round(median(measure[name, False]), 3),
                                 "withHeadingMedianMs": round(median(measure[name, True]), 3),
                                 "withHeadingMaxMs": round(max(measure[name, True]), 3), "trialsPerArm": len(measure[name, True])}
                           for name in CASES}
    return {"measurements": stats, "scopedPassages": FILES_PER_PRODUCT * SECTIONS_PER_FILE}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = fixture()
    with (TemporaryDirectory() as root, patch("app.api.knowledge.uuid4", side_effect=document_ids(data["documents"])),
          patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"})):
        report = evaluate(data, Path(root), None, keyword_trial=trial)
    report["externalCalls"] = 0
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
