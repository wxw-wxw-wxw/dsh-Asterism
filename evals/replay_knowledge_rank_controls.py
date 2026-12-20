"""Check experimental rankers against every predeclared fixed development query."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from compare_knowledge_retrieval import evaluate
from replay_knowledge_fts import replay as replay_fts
from replay_knowledge_keyword_rank import legacy_keyword_ranking, load_replay_inputs, replay as replay_keywords


def development_queries(frozen):
    cases = [item for item in frozen["cases"] if item["split"] == "development"]
    assert len(cases) == 36 and sum(len(item["claims"]) for item in cases) == 43
    queries = [{"id": item["id"], "arm": "fixed", "query": query, "status": 200}
               for item in cases for query in item["queries"]]
    assert len(queries) == 42
    return {"manifest": {"cases": cases}, "searchRequests": queries}


def mixed_notes(path):
    data = json.loads(path.read_bytes())
    data["old_versions"] = {}
    cases = [{"id": row["id"], "split": "development", "claims": row["claims"]} for row in data["cases"]]
    requests = [{key: value for key, value in row.items() if key != "claims"} | {"arm": "fixed", "status": 200} for row in data["cases"]]
    data["cases"] = []
    return data, {"manifest": {"cases": cases}, "searchRequests": requests}


def compare_candidates(fixture, queries, directory):
    directory.mkdir()

    def trial(passages, search, verify):
        return {"keywordRanking": replay_keywords(queries, passages, search, verify),
                "fullText": replay_fts(queries, passages, search, verify)}

    return evaluate(fixture, directory, None, keyword_trial=trial)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path, help="Previous report used to check the matching frozen documents")
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--mixed-notes", type=Path)
    args = parser.parse_args()
    _, fixture, report_hash = load_replay_inputs(args.report, args.snapshot)
    manifest = (args.snapshot / "manifest.json").read_bytes()
    fixed = development_queries(json.loads(manifest))

    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), legacy_keyword_ranking():
        with TemporaryDirectory(prefix="asterism-keyword-controls-") as temp:
            result = compare_candidates(fixture, fixed, Path(temp) / "frozen")
            if args.mixed_notes:
                notes, queries = mixed_notes(args.mixed_notes)
                result["mixedNotes"] = compare_candidates(notes, queries, Path(temp) / "notes")
                result["mixedNotes"]["fixtureSha256"] = sha256(args.mixed_notes.read_bytes()).hexdigest()
    result.update({"externalCalls": 0, "holdoutQueriesRun": 0, "manifestSha256": sha256(manifest).hexdigest(),
                   "provenanceReportSha256": report_hash})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    summaries = lambda item: {key: item[key]["summary"] for key in ("keywordRanking", "fullText")}
    print(json.dumps({"frozen": summaries(result), **({"mixedNotes": summaries(result["mixedNotes"])} if "mixedNotes" in result else {})}))


if __name__ == "__main__":
    main()
