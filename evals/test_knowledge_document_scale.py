"""Contract tests for the document-scale experiment, independent of the embedding model."""
from math import log2
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from benchmark_knowledge_document_scale import metrics, summarize
from knowledge_document_locations import shortlist, source_scopes, terms


class Matrix:
    def __getitem__(self, indices):
        return indices


def rank(names, scope, limit=None):
    chunks = [{"idx": i, "file": name, "text": "same body", "section": None,
               "from": i + 1, "to": i + 1} for i, name in enumerate(names)]

    def identity(_, selected, keys, query, size):
        assert keys == [item["idx"] for item in selected] and len(selected) == size
        if scope:
            prefixes = tuple(s["product"] + "-" + s["release"] + "-" for s in scope)
            assert all(x["file"].startswith(prefixes) for x in selected)
        return selected

    with patch("knowledge_document_locations.rank_passages", side_effect=identity):
        options = {} if limit is None else {"limit": limit}
        return shortlist("same", scope, None, chunks, Matrix(), [terms("same body")] * len(names), **options)


class ScaleTest(unittest.TestCase):
    def test_partial_source_coverage_is_not_a_complete_answer(self):
        row = metrics(["a", "b"], ["other", "a", "third", "fourth", "fifth", "b"])
        self.assertEqual(row["recall1"], 0)
        self.assertEqual(row["recall5"], .5)
        self.assertEqual(row["complete5"], 0)
        self.assertEqual(row["complete10"], 1)
        self.assertEqual(row["rr10"], .5)
        self.assertAlmostEqual(row["ndcg5"], (1 / log2(3)) / (1 + 1 / log2(3)))

    def test_exclude_negatives_from_macro_recall(self):
        rows = [{"targets": targets, "ranked": ["a"], "scopeViolations": 0, "metrics": metrics(targets, ["a"])}
                for targets in (["a"], ["a", "b"], [])]
        result = summarize(rows)
        self.assertEqual(result["recall5"], .75)
        self.assertEqual(result["found5"], 2)
        self.assertEqual(result["targetDocs"], 3)
        self.assertEqual(result["negativeNonempty"], 1)
        self.assertEqual(result["complete5"], .5)
        self.assertNotIn("recall5", summarize(rows[-1:]))

    def test_default_five_and_second_location_are_preserved(self):
        names = list("aaaabcdefga")
        a = rank(names, [])
        b = rank(names, [], 10)
        self.assertEqual(list(a), list("abcde"))
        self.assertEqual(len(a["a"]), 2)
        self.assertEqual(a, dict(list(b.items())[:5]))
        self.assertEqual(len(b), 7)

    def test_scope_is_applied_before_ranking_including_missing_and_comparison(self):
        scopes = source_scopes(["按 PostgreSQL 17 文档查", "比较 PostgreSQL 16 和 17 的差异",
                                "按 PostgreSQL 20 官方文档查", "Gin 能运行在 Go 1.6 吗？"])
        names = ["postgresql-170-old.md", "private.md", "postgresql-16-old.md", "postgresql-17-new.md"]
        self.assertEqual(list(rank(names, scopes[0])), [names[3]])
        self.assertEqual(list(rank(names, scopes[1])), names[2:])
        self.assertEqual(rank(names, scopes[2]), {})
        self.assertEqual(list(rank(names, scopes[3])), names)

    def test_published_results_use_only_the_frozen_pool_and_reproduce_metrics(self):
        folder = Path(__file__).parent
        report = json.loads((folder / "results/asterism-knowledge-document-scale-2026-12-13.json").read_bytes())
        extra = json.loads((folder / "cases/asterism-knowledge-document-scale-v1.json").read_bytes())["documents"]
        sources = report["manifest"]["sources"]
        self.assertEqual(len({s["sha256"] for s in sources}), 1000)
        for size, data in report["results"].items():
            size = int(size)
            control = size in (11, 35, 985)
            eligible = {s["file"] for s in sources[:size]} if not control else set(
                [s["file"] for s in sources if s["file"] not in extra][:size])
            self.assertEqual(len(eligible), size)
            rows = []
            for item in report["manifest"]["cases"]:
                if control and item["group"] != "technical" or size == 50 and item["group"] == "api":
                    continue
                ranked = data["rankings"][item["id"]]
                self.assertLessEqual(len(ranked), 10)
                self.assertTrue(set(ranked) <= eligible)
                self.assertTrue(set(item["targets"]) <= eligible)
                if item["scope"]:
                    prefixes = tuple(s["product"] + "-" + s["release"] + "-" for s in item["scope"])
                    self.assertTrue(all(name.startswith(prefixes) for name in ranked))
                rows.append({**item, "ranked": ranked, "scopeViolations": 0,
                             "metrics": metrics(item["targets"], ranked)})
            self.assertEqual(len(data["rankings"]), len(rows))
            main = [r for r in rows if r["group"] != "api"]
            self.assertEqual(data["groups"]["main"], summarize(main))
            multi = [r for r in main if r["group"] == "technical" and len(r["targets"]) > 1]
            self.assertEqual(data["groups"]["multiTechnical"], summarize(multi))


if __name__ == "__main__":
    unittest.main()
