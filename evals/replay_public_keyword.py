"""Replay actual DSH queries through both Knowledge settings without model calls."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from compare_knowledge_retrieval import ROOT, evaluate, project_hit


FIXTURE = ROOT / "evals/cases/knowledge-public-keyword.json"
SETTING = "MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH"


def replay(fixture, runs, search, verify_hit):
    cases = {case["id"]: case for case in fixture["cases"]}
    rows = []
    for origin, run in runs.items():
        for case in run["cases"]:
            support = cases[case["id"]].get("support")
            for step, attempt in enumerate(case["searches"], 1):
                if attempt.get("status") not in ("ok", "empty"):
                    continue
                variants = {}
                for arm, setting in (("off", "0"), ("on", "1")):
                    os.environ[SETTING] = setting
                    output = search(attempt["query"], True)
                    hits = output["matches"]
                    for hit in hits:
                        verify_hit(hit)
                    rank = next((rank for rank, hit in enumerate(hits, 1) if support
                                 and hit["filename"] == support["filename"]
                                 and support["passage"] in hit["text"]), None)
                    variants[arm] = {"retrieval": output["retrieval"], "supportRank": rank,
                                     "hits": [project_hit(hit) for hit in hits]}
                live_order = [project_hit(hit) for hit in attempt["matches"]]
                live_retrieval = {key: value for key, value in attempt["retrieval"].items() if key != "note"}
                rows.append({"id": case["id"], "origin": origin, "step": step,
                             "query": attempt["query"], "translated": attempt["translated"],
                             "liveModeReproduced": variants[origin]["retrieval"] == live_retrieval,
                             "liveOrderReproduced": variants[origin]["hits"] == live_order,
                             "variants": variants})
    return {"externalCalls": 0, "queries": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("off", type=Path)
    parser.add_argument("on", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    fixture_bytes = FIXTURE.read_bytes()
    fixture = json.loads(fixture_bytes)
    runs = {arm: json.loads(getattr(args, arm).read_bytes()) for arm in ("off", "on")}
    expected_ids = [case["id"] for case in fixture["cases"]]
    for arm, run in runs.items():
        if (run["state"] != "complete" or run["queryPolicy"] != "agent-selected" or run["keywordArm"] != arm
                or [case["id"] for case in run["cases"]] != expected_ids or run["maxToolSearches"] != 2):
            raise ValueError(f"Unexpected public Knowledge run: {arm}")
    if runs["off"]["route"] != runs["on"]["route"] or runs["off"]["corpus"] != runs["on"]["corpus"]:
        raise ValueError("The compared runs changed model or corpus")

    previous = os.environ.get(SETTING)
    try:
        with TemporaryDirectory(prefix="asterism-public-keyword-") as directory:
            trial = lambda _passages, search, verify_hit: replay(fixture, runs, search, verify_hit)
            replayed = evaluate({"documents": fixture["documents"], "old_versions": {}, "cases": []},
                                Path(directory), None, keyword_trial=trial)
    finally:
        if previous is None:
            os.environ.pop(SETTING, None)
        else:
            os.environ[SETTING] = previous
    if replayed["current_passages"] != runs["off"]["corpus"]["currentPassages"]:
        raise ValueError("The replay changed the corpus")
    archive = {"fixture": FIXTURE.relative_to(ROOT).as_posix(), "fixtureSha256": sha256(fixture_bytes).hexdigest(),
               **runs, "replay": replayed}
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(archive, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps({"replayedQueries": len(replayed["queries"]),
                      "modesReproduced": sum(row["liveModeReproduced"] for row in replayed["queries"]),
                      "ordersReproduced": sum(row["liveOrderReproduced"] for row in replayed["queries"])}, indent=2))


if __name__ == "__main__":
    main()
