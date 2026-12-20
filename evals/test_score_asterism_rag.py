import json
import unittest

from score_asterism_rag import evidence, reply_outcome, score


class CalibrationScoringTest(unittest.TestCase):
    def test_hybrid_windows_are_evidence_only_when_sent_to_the_model(self):
        hit = {"filename": "fixture.md", "start_line": 9, "end_line": 9, "text": "Verified literal."}
        row = {"arm": "C", "knowledge": True, "steps": [{"receivedResults": []}],
               "results": [{"id": "direct", "text": json.dumps({"data": {"matches": [], "native_matches": [hit]}})}]}
        self.assertEqual(evidence(row), [])
        row["steps"][0]["receivedResults"].append("direct")
        self.assertEqual(evidence(row), [{"file": "fixture.md", "from": 9, "to": 9, "text": "Verified literal."}])

    def test_native_grep_preserves_evidence_from_plain_text_notes(self):
        row = {"arm": "A", "steps": [{"receivedResults": ["source"]}],
               "results": [{"id": "source", "text": "笔记.txt\nLine 3: 冷副本留在工作室以外。"}]}
        self.assertEqual(evidence(row), [{"file": "笔记.txt", "from": 3, "to": 3, "text": "冷副本留在工作室以外。"}])

    def test_separates_missing_evidence_missing_citation_and_wrong_answer(self):
        claim = {"file": "fixture.md", "line": 8, "anchor": "a directly supporting sentence"}
        cite = {"file": "fixture.md", "from": 8, "to": 8, "claims": [0]}
        cases = ["missing-evidence", "missing-citation", "wrong-answer", "no-answer"]
        manifest = {"cases": [{"id": key, "claims": [] if key == "no-answer" else [claim]} for key in cases]}
        rows, grades = [], {}
        for key in cases:
            for arm in ("A", "B"):
                content = '<path>fixture.md</path>\n8: a directly supporting sentence' if arm == "A" else json.dumps({
                    "data": {"matches": [{"filename": "fixture.md", "start_line": 8, "end_line": 8,
                                          "text": "a directly supporting sentence", "citation_id": "fixture/v1/c1"}]},
                })
                rows.append({"id": key, "arm": arm, "end": "completed", "elapsedMs": 1, "answer": "A user-facing reply.",
                             "results": [{"id": "source", "text": content}], "sourceChecks": [],
                             "steps": [{"calls": [], "receivedResults": [] if key == "missing-evidence" else ["source"]}]})
                grades[key + "/" + arm] = {"facts": [] if key == "no-answer" else [key != "wrong-answer"],
                                            "abstained": key == "no-answer",
                                            "citations": [cite] if key in {"missing-evidence", "wrong-answer"} else []}
        result = score({"manifest": manifest, "results": rows, "diagnostic": []}, grades)
        by_name = {row["id"]: row for row in result["cases"] if row["arm"] == "A"}
        self.assertFalse(by_name["missing-evidence"]["retrievedClaims"])
        self.assertEqual(by_name["missing-evidence"]["toolReturnedClaims"], 1)
        self.assertEqual(by_name["missing-evidence"]["evidenceGap"], "tool_result_not_in_model_input")
        self.assertEqual(by_name["missing-evidence"]["unsupportedCitations"], 1)
        self.assertTrue(by_name["missing-citation"]["retrievedClaims"])
        self.assertFalse(by_name["missing-citation"]["citedClaims"])
        self.assertTrue(by_name["wrong-answer"]["citedClaims"])
        self.assertFalse(by_name["wrong-answer"]["answerCorrect"])
        self.assertEqual([by_name[key]["failureStage"] for key in cases],
                         ["missing_evidence", "missing_citation", "wrong_answer", None])
        self.assertTrue(by_name["no-answer"]["grounded"])
        self.assertEqual(result["paired"], {"both": 1, "AOnly": 0, "BOnly": 0, "neither": 3})

    def test_counts_calls_after_equivalent_evidence_in_either_knowledge_arm(self):
        primary = {"file": "fixture.md", "line": 8, "anchor": "primary statement"}
        equivalent = {"file": "fixture.md", "line": 11, "anchor": "equivalent statement"}
        result_text = json.dumps({"data": {"matches": [{"filename": "fixture.md", "start_line": 11, "end_line": 12,
                                 "text": "equivalent statement", "citation_id": "fixture/v1/c2"}]}})
        rows, grades = [], {}
        for arm in ("A", "B"):
            rows.append({"id": "pair", "arm": arm, "end": "completed", "knowledge": True, "elapsedMs": 1, "answer": "The equivalent statement.",
                         "results": [{"id": "first", "text": result_text}], "sourceChecks": [],
                         "steps": [{"receivedResults": [], "calls": ["first"]},
                                   {"receivedResults": ["first"], "calls": ["unnecessary"]},
                                   {"receivedResults": ["first"], "calls": []}]})
            grades["pair/" + arm] = {"facts": [True], "citations": [{"file": "fixture.md", "from": 11, "to": 11, "claims": [0]}]}
        report = {"manifest": {"cases": [{"id": "pair", "claims": [primary]}]}, "results": rows, "diagnostic": []}
        result = score(report, grades, {"pair": {"0": [equivalent]}})
        for row in result["cases"]:
            self.assertEqual(row["strictRetrievedClaims"], 0)
            self.assertEqual(row["firstFullEvidenceStep"], 2)
            self.assertEqual(row["toolCallsAfterFullEvidence"], 1)
            self.assertTrue(row["grounded"])

    def test_tool_markup_and_empty_completions_do_not_count_as_abstentions(self):
        markup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="glob">\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
        rows = [{"id": "missing", "arm": arm, "end": "completed", "answer": answer, "elapsedMs": 1,
                 "results": [], "sourceChecks": [], "steps": []}
                for arm, answer in (("A", markup), ("B", "\n"))]
        report = {"manifest": {"cases": [{"id": "missing", "claims": []}]}, "results": rows, "diagnostic": []}
        grades = {"missing/" + arm: {"facts": [], "abstained": True} for arm in ("A", "B")}
        result = score(report, grades)
        self.assertEqual([row["replyOutcome"] for row in result["cases"]], ["tool_markup", "empty"])
        self.assertTrue(all(not row["answerCorrect"] for row in result["cases"]))
        self.assertEqual(result["totals"]["A"]["failureStages"], {"incomplete_reply": 1})
        self.assertEqual(result["totals"]["A"]["replyOutcomes"]["tool_markup"], 1)
        self.assertEqual(reply_outcome({"end": "completed", "answer": f"Here is an example:\n```\n{markup}\n```"}), "answered")
        self.assertEqual(reply_outcome({"end": "completed", "answer": f"{markup}\nA visible answer.\n{markup}"}), "answered")
        self.assertEqual(reply_outcome({"end": "error", "answer": "Partial answer."}), "failed")


if __name__ == "__main__":
    unittest.main()
