"""Prepare a frozen sentence-excerpt A/B and supply deterministic IDs to its isolated backend."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid5

from audit_knowledge_keyword_misses import expand_with_excerpts, scoped
from compare_knowledge_retrieval import evaluate
from eval_asterism_rag_fixed import matches
from replay_knowledge_keyword_rank import load_replay_inputs
from replay_knowledge_short_queries import rated
from verify_knowledge_keyword_ranking import DOCUMENT_ID_NAMESPACE


SELECTION = (("f-p08", "A"), ("f-g03", "A"), ("f-x03", "B"), ("f-p03", "B"), ("f-i10", "B"))
HOLDOUT = tuple((case, "B") for case in ("f-p11", "f-p12", "f-p13", "f-g11", "f-i11", "f-i13", "f-x07", "f-x09"))
EXCERPT_BYTES = 384


def document_ids(names):
    return [uuid5(NAMESPACE_URL, DOCUMENT_ID_NAMESPACE + name) for name in names]


def prepare(report, archive_rows, search, verify, *, split="development"):
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    output = []
    for case_id, arm in HOLDOUT if split == "holdout" else SELECTION:
        case = cases[case_id]
        assert case["split"] == split
        recorded, = [row for row in report["results"] if (row["id"], row["arm"]) == (case_id, arm)]
        pending = [row for row in archive_rows if (row["id"], row["arm"]) == (case_id, arm)]
        batches = [[call["args"] for call in step["calls"] if call["name"] == "knowledge_search"] for step in recorded["steps"]]
        calls = [args for batch in batches for args in batch]
        assert len(calls) == len(pending) == 2
        searches = []
        for args in calls:
            query = args["query"]
            candidates = [row for row in pending if row["query"] == query]
            if len(candidates) > 1:
                candidates = [row for row in candidates if row["scope"] and all(args.get(key) == value for key, value in row["scope"].items())]
            row, = candidates
            response = search(query, True, source=row["scope"], language_hints=True)
            baseline = response["matches"]
            replay = rated(response, case["claims"], verify)
            if split == "development":
                assert json.loads(json.dumps(replay)) == row["results"]["optimized"]
            assert all(scoped(hit, row["scope"]) for hit in baseline)
            mixed = re.search(r"[\u3400-\u9fff]", query) and re.search(r"[a-zA-Z]", query)
            additional = []
            if mixed and len(baseline) == 3 and response["retrieval"]["mode"] == "multi_term_coverage":
                with patch("app.services.knowledge_keyword_search.PROMPT_SEARCH_LIMIT", 7):
                    wide = search(query, True, source=row["scope"], language_hints=True)["matches"]
                assert all(scoped(hit, row["scope"]) for hit in wide)
                additional = expand_with_excerpts(baseline, wide, query, EXCERPT_BYTES, verify, sentences=True)[3:]
            searches.append({"args": args, "scope": row["scope"], "baseline": baseline, "additional": additional})
        coverage = {key: [index for index, claim in enumerate(case["claims"])
                          if any(matches(claim, hit) for item in searches for group in keys for hit in item[group])]
                    for key, keys in (("A", ("baseline",)), ("B", ("baseline", "additional")))}
        item = {"id": case_id, "archiveArm": arm, "searches": searches, "strictEvidence": coverage}
        if split == "holdout":
            item["searchBatches"] = [len(batch) for batch in batches if batch]
        output.append(item)
    return output


def heldout_searches(report):
    assert report["comparison"]["split"] == "holdout"
    for request in report["searchRequests"]:
        if (request["id"], request["arm"]) not in HOLDOUT:
            continue
        scope = {key: request[field] for key, field in (("source_product", "sourceProduct"),
                                                       ("source_release", "sourceRelease")) if request.get(field)}
        assert request["status"] == 200 and len(scope) in (0, 2)
        yield {**request, "scope": scope}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("ranking", type=Path, nargs="?")
    parser.add_argument("output", type=Path)
    parser.add_argument("--holdout", action="store_true")
    args = parser.parse_args()
    report, fixture, archive_hash = load_replay_inputs(args.archive, args.snapshot)
    manifest_hash = sha256((args.snapshot / "manifest.json").read_bytes()).hexdigest()
    if args.holdout:
        assert args.ranking is None and report["comparison"]["manifestSha256"] == manifest_hash
        rows = list(heldout_searches(report))
        provenance = {"split": "holdout"}
    else:
        assert args.ranking is not None
        ranking_bytes = args.ranking.read_bytes()
        ranking = json.loads(ranking_bytes)
        assert ranking["independentSha256"] == archive_hash and ranking["documentIdNamespace"] == DOCUMENT_ID_NAMESPACE
        rows = ranking["independent"]["rows"]
        provenance = {"rankingSha256": sha256(ranking_bytes).hexdigest()}
    with TemporaryDirectory(prefix="asterism-excerpts-") as temp:
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), \
                patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = evaluate(fixture, Path(temp), None, keyword_trial=lambda _, search, verify:
                              {"cases": prepare(report, rows, search, verify, split=provenance.get("split", "development"))})
    result.update(manifestSha256=manifest_hash, archiveSha256=archive_hash, excerptBytes=EXCERPT_BYTES, **provenance)
    with args.output.open("x", encoding="utf-8") as file:
        file.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps([{key: item[key] for key in ("id", "archiveArm", "strictEvidence")} for item in result["cases"]]))


if __name__ == "__main__":
    main()
elif os.environ.get("ASTERISM_EXCERPT_MANIFEST"):
    from app.api import knowledge
    from app.config import DATABASE_URL
    from app.main import app  # noqa: F401

    trial_dir = Path(os.environ["ASTERISM_EXCERPT_RUN"]).resolve()
    if DATABASE_URL != "sqlite:///" + (trial_dir / "knowledge.db").as_posix():
        raise RuntimeError("The excerpt trial requires its own SQLite database.")
    manifest = json.loads(Path(os.environ["ASTERISM_EXCERPT_MANIFEST"]).read_bytes())
    planned_ids = iter(document_ids(item["file"] for item in manifest["documents"]))
    knowledge.uuid4 = lambda: next(planned_ids)
