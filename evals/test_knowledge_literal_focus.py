"""Check the frozen technical-query comparison without calling the model."""

from hashlib import sha256
import json
from pathlib import Path
import unittest

from score_asterism_rag import evidence, score, supports


ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "evals/results"
PAIRS = {"crossover": "technical-coverage", "syntaxCrossover": "postgres-syntax"}


def read(name):
    return json.loads((RESULTS / f"asterism-knowledge-{name}-2026-12-13.json").read_bytes())


class KnowledgeComparisonTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.replay = read("literal-focus")

    def test_recompute_query_coverage_from_per_lookup_evidence(self):
        groups = [self.replay["groups"], *(self.replay[key]["groups"] for key in PAIRS)]
        for table in groups:
            for group in table.values():
                for arm, totals in group["totals"].items():
                    facts = complete = negative_hits = changed = displaced = 0
                    for row in group["rows"]:
                        found = set()
                        for slot in row["slots"]:
                            base = slot["arms"]["baseline"]
                            actual = slot["arms"].get(arm, base)
                            self.assertLessEqual(len(actual["hits"]), 3)
                            changed += actual["hits"] != base["hits"]
                            displaced += sum(hit not in actual["hits"] for hit in base["hits"])
                            if not row["claims"]:
                                negative_hits += len(actual["hits"])
                            if arm == "filtered_syntax":
                                self.assertEqual(actual["hits"][:min(2, len(base["hits"]))], base["hits"][:2])
                            if arm == "scoped" and base["hits"]:
                                self.assertEqual(actual, base)
                            found.update(actual["found"])
                        self.assertEqual(sorted(found), row["found"][arm])
                        self.assertTrue(found.issubset(range(row["claims"])))
                        facts += len(found)
                        complete += 0 < len(found) == row["claims"]
                    self.assertEqual([facts, complete, negative_hits, changed, displaced],
                                     [totals[key] for key in ("facts", "complete", "negativeHits", "changed", "displaced")])

    def test_crossover_uses_the_successful_keyword_calls_of_both_live_arms(self):
        for key, name in PAIRS.items():
            live = read(name + "-live")
            self.assertEqual(self.replay["fingerprints"][key], live["rawTraceSha256"])
            requests = [item for item in live["backendSearches"] if item["mode"] == "keyword" and item["status"] == 200]
            self.assertEqual(len(requests), self.replay[key]["verifiedKeywordLookups"])
            for arm, group in self.replay[key]["groups"].items():
                for row in group["rows"]:
                    queries = [item["query"] for item in requests if item["arm"] == arm and item["id"] == row["id"]]
                    self.assertEqual(queries, [slot["arms"]["baseline"]["query"] for slot in row["slots"]])

    def test_regrade_local_traces_and_verify_citations_in_answer(self):
        for name in PAIRS.values():
            live = read(name + "-live")
            path = ROOT / live["rawTrace"]
            if not path.is_file():
                self.skipTest("Regrading requires the local DSH traces")
            raw = path.read_bytes()
            self.assertEqual(sha256(raw).hexdigest(), live["rawTraceSha256"])
            trial = json.loads(raw)
            claims = {case["id"]: case["claims"] for case in trial["manifest"]["cases"]}
            for turn in trial["results"]:
                checked = {ref["id"] for ref in turn["sourceChecks"] if ref["verified"]}
                for ref in live["grades"][turn["id"] + "/" + turn["arm"]]["citations"]:
                    for i in ref["claims"]:
                        self.assertTrue(any(
                            hit["citation"] in checked and hit["citation"] in turn["answer"]
                            and all(hit[k] == ref[k] for k in ("file", "from", "to"))
                            and supports(claims[turn["id"]][i], hit) for hit in evidence(turn)
                        ))
            rescored = score(trial, live["grades"])
            self.assertEqual(rescored["paired"], live["paired"])
            self.assertEqual(rescored["totals"], live["totals"])
