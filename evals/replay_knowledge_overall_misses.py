"""Replay archived Knowledge misses through the local prompt search endpoint."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unicodedata import normalize
from unittest.mock import patch
from uuid import UUID

from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_keyword_rank import LABELLED_FILE
from score_asterism_rag import evidence, supports


CONTROL = {
    "f-p12": [("MERGE Synopsis", "postgresql", "16"), ("MERGE Synopsis", "postgresql", "17")],
    "f-x08": [("Conn.Close", None, None), ("FOR UPDATE locked modified deleted current transaction ends", None, None)],
    "f-p02": [("sequence rollback abort immediately visible", "postgresql", "17")],
    "f-x01": [("Goroutines inside a middleware read-only copy", None, None),
              ("outgoing client requests context controls cancellation", None, None)],
    "f-x02": [("retry the transaction until it succeeds", None, None),
              ("DB BeginTx context canceled roll back Tx Commit", None, None)],
    "backup-offsite": [("冷副本 工作室以外", None, None)],
}
GO_CLUE = re.compile(
    r"\b(?:[a-z][a-z0-9_]*\.)?[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*){0,2}\b"
    r"|\b(?:context|sync|net/http|http|database/sql|sql)\b", re.ASCII)


def locator(hit):
    return hit["filename"], hit["start_line"], hit["end_line"]


def frozen_inputs(scored_path, snapshot, repository):
    scored = json.loads(scored_path.read_bytes())
    trace_bytes = (repository / scored["rawTrace"]).read_bytes()
    assert sha256(trace_bytes).hexdigest() == scored["rawTraceSha256"]
    trace = json.loads(trace_bytes)
    frozen = json.loads((snapshot / "manifest.json").read_bytes())
    assert trace["complete"] and frozen["documents"] == trace["manifest"]["documents"]
    assert all(case in frozen["cases"] for case in trace["manifest"]["cases"])
    docs, sources = {}, {}
    for item in frozen["documents"]:
        filename = item["file"]
        payload = (snapshot / "corpus" / filename).read_bytes()
        assert sha256(payload).hexdigest() == item["sha256"]
        docs[filename] = payload.decode()
        if trace["comparison"]["split"] == "holdout+development":
            product, release = LABELLED_FILE.fullmatch(filename).groups()
            sources[filename] = {"source_product": product, "source_release": release}
    observed_ids = {}
    for turn in trace["results"]:
        if turn["arm"] != "B":
            continue
        for result in turn["results"]:
            if result.get("error"):
                continue
            for hit in (json.loads(result["text"]).get("data") or {}).get("matches", []):
                identifier = UUID(hit["document_id"])
                assert observed_ids.setdefault(hit["filename"], identifier) == identifier
    ids = [observed_ids.get(file, default) for file, default in zip(docs, document_ids(docs), strict=True)]
    fixture = {"documents": docs, "source_labels": sources, "old_versions": {}, "cases": []}
    return scored, trace, fixture, ids


def tool_attempts(turn):
    results = {item["id"]: item for item in turn["results"]}
    received = {item for step in turn["steps"] for item in step["receivedResults"]}
    attempts = []
    for index, step in enumerate(turn["steps"], 1):
        for call in step["calls"]:
            if call["name"] != "knowledge_search":
                continue
            result = results[call["id"]]
            receipt = json.loads(result["text"])
            attempts.append({"step": index, "args": call["args"], "status": receipt["status"],
                             "seen": call["id"] in received,
                             "passages": [locator(hit) for hit in (receipt.get("data") or {}).get("matches", [])]})
    return attempts


def replay(scored, trace, passages, search, verify):
    cases = {case["id"]: case for case in trace["manifest"]["cases"]}
    outputs = []
    for grade in scored["cases"]:
        if grade["arm"] != "B" or grade["failureStage"] != "missing_evidence":
            continue
        case_id = grade["id"]
        case = cases[case_id]
        turn, = (row for row in trace["results"] if (row["id"], row["arm"]) == (case_id, "B"))
        attempt = tool_attempts(turn)
        equivalent = scored["equivalentEvidence"].get(case_id, {})
        gold = [[claim, *equivalent.get(str(index), [])] for index, claim in enumerate(case["claims"])]
        clues = " ".join(dict.fromkeys(GO_CLUE.findall(normalize("NFKC", case["question"]))))

        def covered(hit):
            passage = {"file": hit["filename"], "from": hit["start_line"], "to": hit["end_line"], "text": hit["text"]}
            return [index + 1 for index, sources in enumerate(gold) if any(supports(item, passage) for item in sources)]

        def lookup(query, mode, product, release, required=None, *, wider=False):
            source = {"source_product": product, "source_release": release} if product else None
            kwargs = {"go_context": clues} if mode == "keyword" and not required and product in (None, "go") else {}
            response = search(query, mode == "keyword", mode=mode, source=source,
                              required_terms=required, **kwargs)
            hits = response["matches"]
            assert len(hits) <= (12 if wider else 3)
            for hit in hits:
                verify(hit)
                assert not source or all(hit[key] == value for key, value in source.items())
            return {"q": query, "mode": mode, "scope": source, "requiredTerms": required,
                    "retrieval": response.get("retrieval", {"mode": response.get("http_status")}),
                    "hits": [{"ref": locator(hit), "claims": covered(hit)} for hit in hits]}

        dispatched = []
        for request in trace["searchRequests"]:
            if (request["id"], request["arm"]) != (case_id, "B"):
                continue
            assert request["status"] == 200
            request_args = next(item["args"] for item in attempt if item["args"]["query"] == request["query"]
                                and item["status"] != "waiting_for_first_search_result"
                                and (not item["args"].get("source_release")
                                     or item["args"]["source_release"] == request.get("sourceRelease")))
            params = (request["query"], request["mode"], request.get("sourceProduct"), request.get("sourceRelease"),
                      request_args.get("required_terms") if request["mode"] == "keyword" else None)
            normal = lookup(*params)
            if request["mode"] == "keyword":
                with patch("app.api.knowledge.PROMPT_SEARCH_LIMIT", 12):
                    wide = lookup(*params, wider=True)
                normal["widerProbe"] = wide["hits"]
            dispatched.append(normal)

        blocked = []
        for item in attempt:
            if item["status"] == "waiting_for_first_search_result":
                args = item["args"]
                blocked.append(lookup(args["query"], args.get("mode", "keyword"), args.get("source_product"),
                                      args.get("source_release"), args.get("required_terms")))
        controls = [lookup(query, "keyword", product, release) for query, product, release in CONTROL[case_id]]
        gold_present = {index for hit in passages for index in covered(hit)}
        assert gold_present == set(range(1, len(gold) + 1))
        historical_passages = {(hit["file"], hit["from"], hit["to"]) for hit in evidence(turn)}
        replay_passages = {tuple(hit["ref"]) for call in dispatched for hit in call["hits"]}
        outputs.append({"id": case_id, "gold": gold, "archived_coverage": grade["retrievedClaims"],
                        "archived_tool_attempts": attempt, "archived_passages_reproduced": historical_passages == replay_passages,
                        "replay_only_passages": sorted(replay_passages - historical_passages),
                        "archive_only_passages": sorted(historical_passages - replay_passages),
                        "dispatched": dispatched, "blocked_replayed": blocked, "control": controls})
    return {"cases": outputs}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    repository = Path(__file__).resolve().parents[1]
    state = repository / "experiments/dsh-local/.state"
    model = state / "em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59"
    assert model.is_dir(), "Use the existing local embedding snapshot"
    env = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE", "MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0",
           "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "0"}
    report = {"externalCalls": 0, "modelRevision": model.name, "cohorts": {}}
    for group, directory in (("tech", "rag-formal-v1"), ("synthetic", "rag-synthetic-overall-dec11")):
        scored, trace, fixture, ids = frozen_inputs(
            repository / f"evals/results/asterism-knowledge-overall-{group}-2026-12-11.json", state / directory, repository)
        with TemporaryDirectory() as temp, patch.dict(os.environ, env), patch("app.api.knowledge.uuid4", side_effect=ids):
            report["cohorts"][group] = evaluate(fixture, Path(temp), None, production_vector_snapshot=model,
                                                keyword_trial=lambda p, search, verify: replay(scored, trace, p, search, verify))
        report["cohorts"][group]["archiveSha256"] = scored["rawTraceSha256"]
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
