"""Measure the edition index or single-term routing using the Knowledge API."""

import argparse
from collections import defaultdict
from contextlib import closing, nullcontext
import json
import os
from pathlib import Path
import sqlite3
from statistics import median, quantiles
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from compare_knowledge_retrieval import evaluate


DOCUMENTS = 80
SECTIONS = 125
INDEX = "edition_probe"


def fixture():
    documents = {}
    labels = {}
    for number in range(DOCUMENTS):
        release = "1.25" if number < 4 else f"2.{number // 4}"
        filename = f"go-{release}-edition-{number}.md"
        blocks = []
        for position in range(SECTIONS):
            text = "A task lease may be released after protecting the immutable state. " * 12
            unique = " quartzcheckpoint" if (number, position) == (0, 17) else ""
            blocks.append(f"## Section {position}\n{text}{unique}\n")
        documents[filename] = "\n".join(blocks)
        labels[filename] = {"source_product": "go", "source_release": release}
    return {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}


def trial(database, passages, search, verify):
    assert len(passages) == DOCUMENTS * SECTIONS
    scope = {"source_product": "go", "source_release": "1.25"}
    cases = [
        ("scoped_exact", "quartzcheckpoint", scope),
        ("scoped_fallback", "quartzcheckpoint missingtag", scope),
        ("scoped_missing", "quartzcheckpoint", {**scope, "source_release": "1.99"}),
        ("unscoped_empty", "unreachablekey neverseen", {}),
    ]
    complete = {}
    measures = defaultdict(list)
    index_size = None
    with closing(sqlite3.connect(database)) as db:
        def occupied_bytes():
            pages = db.execute("PRAGMA page_count").fetchone()[0]
            unused = db.execute("PRAGMA freelist_count").fetchone()[0]
            return (pages - unused) * db.execute("PRAGMA page_size").fetchone()[0]

        for indexed in (False, True, True, False):
            before = occupied_bytes()
            if indexed:
                db.execute(f"CREATE INDEX IF NOT EXISTS {INDEX} ON knowledge_versions "
                           "(source_product, source_release, document_id, version)")
                db.commit()
                if index_size is None:
                    index_size = occupied_bytes() - before
            else:
                db.execute(f"DROP INDEX IF EXISTS {INDEX}")
                db.commit()
            for combined in ("0", "1"):
                with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": combined}):
                    for name, query, edition in cases:
                        request = lambda: search(query, True, source=edition, language_hints=True)
                        warmup = request()
                        key = (combined, name)
                        if key in complete:
                            assert warmup == complete[key]
                        else:
                            complete[key] = warmup
                            for hit in warmup["matches"]:
                                verify(hit)
                        for _ in range(10):
                            start = perf_counter()
                            result = request()
                            measures[key, indexed].append((perf_counter() - start) * 1000)
                            assert result == warmup
    assert complete["0", "scoped_exact"]["retrieval"]["mode"] == "exact"
    assert complete["1", "scoped_fallback"]["retrieval"]["mode"] == "single_term"
    assert complete["1", "scoped_missing"]["source_scope"]["status"] == "missing"
    measurements = []
    for (combined, name), counterpart in complete.items():
        row = {"combined": combined == "1", "case": name, "mode": counterpart["retrieval"]["mode"]}
        for enabled, field in ((False, "current"), (True, "editionIndex")):
            values = measures[(combined, name), enabled]
            row[field] = {"queries": len(values), "medianMs": round(median(values), 3),
                          "p95Ms": round(quantiles(values, n=20, method="inclusive")[18], 3)}
        measurements.append(row)
    return {"documents": DOCUMENTS, "editionIndexBytes": index_size, "identicalResponses": True, "measurements": measurements}


def single_term_trial(passages, search, verify):
    assert len(passages) == DOCUMENTS * SECTIONS
    times = defaultdict(list)
    expected = None
    scope = {"source_product": "go", "source_release": "1.25"}

    def sample():
        return search("quartzcheckpoint", True, source=scope, language_hints=True)

    for old_routing in (True, False, False, True):
        previous = patch("app.api.knowledge.needs_combined_keyword_search", return_value=True) if old_routing else nullcontext()
        with previous, patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}):
            warm = sample()
            if expected is None:
                expected = warm
                hit, = warm["matches"]
                verify(hit)
            else:
                assert warm == expected
            for _ in range(15):
                start = perf_counter()
                response = sample()
                times[old_routing].append((perf_counter() - start) * 1000)
                assert response == warm
    return {"documents": DOCUMENTS, "identicalResponses": True, "queriesPerPath": 30,
            "medianMs": {"combinedPreviously": round(median(times[True]), 3),
                         "exactPath": round(median(times[False]), 3)}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--single-term-path", action="store_true")
    args = parser.parse_args()
    state = Path(__file__).resolve().parents[1] / "experiments" / "dsh-local" / ".state"
    with TemporaryDirectory(prefix="knowledge-edition-index-", dir=state) as temp:
        directory = Path(temp)
        if args.single_term_path:
            result = evaluate(fixture(), directory, None, keyword_trial=single_term_trial)
        else:
            # Keep the routing used in the original index comparison.
            with patch("app.api.knowledge.needs_combined_keyword_search", return_value=True):
                result = evaluate(fixture(), directory, None,
                                  keyword_trial=lambda *args: trial(directory / "evaluation.db", *args))
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
