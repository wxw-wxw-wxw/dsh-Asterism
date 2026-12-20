"""Compare no scope, late filtering, and pre-scoped retrieval on public frozen docs."""

import argparse
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
import re
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns
from unittest.mock import patch
from uuid import UUID

from compare_knowledge_retrieval import LIMIT, evaluate, project_hit
from eval_asterism_rag_fixed import matches


LABELLED_FILE = re.compile(r"(postgresql|go|gin)-(\d+(?:\.\d+)*)-[a-z-]+\.md")
MERGE_FILES = ("postgresql-16-merge.md", "postgresql-17-merge.md")
MODES = ("unfiltered", "filter_top3", "pre_scoped")


def select_documents(editions, product, version):
    return {name for name, label in editions.items() if label == (product, version)}


def make_probes(formal, calibration, alternatives):
    development = {case["id"]: case for case in formal["cases"] if case["split"] == "development"}
    merge = next(case for case in calibration["cases"] if case["id"] == "p03-merge-version")
    merge16, merge17 = merge["claims"]
    assert (merge16["file"], merge17["file"]) == MERGE_FILES
    return [
        ("f-p07", "postgresql", "17", "MERGE WHEN", [development["f-p07"]["claims"]]),
        ("f-p02", "postgresql", "17", development["f-p02"]["queries"][0], [development["f-p02"]["claims"]]),
        ("f-g09", "go", "1.25", "WaitGroup Go 1.25 added", [[claim] for claim in development["f-g09"]["claims"]]),
        ("p03-v16", "postgresql", "16", "MERGE RETURNING", [[merge16, *alternatives[merge["id"]]["0"]]]),
        ("p03-v17", "postgresql", "17", "MERGE RETURNING", [[merge17]]),
        ("missing-postgresql", "postgresql", "18", "MERGE WHEN", []),
        ("missing-go", "go", "1.2", "WaitGroup Go panic", []),
    ]


def rated(hits, claim_groups, allowed, verify_hit):
    assert len(hits) <= LIMIT
    for hit in hits:
        verify_hit(hit)
    ranks = {index: next((rank for rank, hit in enumerate(hits, 1) if any(matches(claim, hit) for claim in group)), None)
             for index, group in enumerate(claim_groups)}
    return {"hits": [{**project_hit(hit), "sourceEditionAllowed": hit["filename"] in allowed,
                      "startLine": hit["start_line"], "endLine": hit["end_line"]} for hit in hits],
            "claimRanks": {index: rank for index, rank in ranks.items() if rank is not None}}


def time_searches(search, probes, mode, repeats):
    groups = {"unfiltered": [], "pre_scoped": [], "missing_scope": []}
    for index in range(repeats + 1):
        for _, product, release, query, claims in probes:
            source = {"source_product": product, "source_release": release}
            if claims:
                arms = [("unfiltered", None), ("pre_scoped", source)]
                if index % 2:
                    arms.reverse()
            else:
                arms = [("missing_scope", source)]
            for arm, scope in arms:
                started = perf_counter_ns()
                response = search(query, True, mode=mode, source=scope)
                duration_ms = (perf_counter_ns() - started) / 1_000_000
                if arm == "missing_scope":
                    assert response["source_scope"]["status"] == "missing" and not response["matches"]
                elif scope:
                    assert response["source_scope"] == {**scope, "status": "present"}
                    assert all(all(hit[key] == value for key, value in scope.items()) for hit in response["matches"])
                if index:
                    groups[arm].append(duration_ms)
    return {arm: {"samples": len(values), "medianMs": round(median(values), 2),
                  "p95Ms": round(sorted(values)[ceil(len(values) * .95) - 1], 2)} for arm, values in groups.items()}


def replay(bodies, editions, probes, directory, merge_first, *, production_filter=False, vector_model=None, repeats=0):
    # Hold equal-score document ordering constant across all scope arms in this trial.
    order = [merge_first, *sorted(set(bodies) - {merge_first})]
    ids = {name: UUID(int=position, version=4) for position, name in enumerate(order, 1)}
    checks = 0
    mode = "vector" if vector_model else "keyword"

    def run_scope(folder, names, selected, full):
        nonlocal checks
        folder.mkdir()
        documents = {name: bodies[name] for name in order if name in names}
        labels = {name: {"source_product": editions[name][0], "source_release": editions[name][1]} for name in documents}

        def trial(passages, search, verify_hit):
            rows = {}
            for probe_id, product, version, query, claims in selected:
                allowed = select_documents(editions, product, version)
                if claims:
                    assert all(any(matches(claim, hit) for claim in group for hit in passages) for group in claims)
                hits = search(query, True, mode=mode)["matches"]
                rows[probe_id] = rated(hits, claims, allowed, verify_hit)
                if full:
                    rows[probe_id + "-late"] = rated([hit for hit in hits if hit["filename"] in allowed], claims, allowed, verify_hit)
                    if production_filter:
                        source = {"source_product": product, "source_release": version}
                        filtered = search(query, True, mode=mode, source=source)
                        assert filtered["source_scope"] == {**source, "status": "present" if allowed else "missing"}
                        assert all(hit["filename"] in allowed and all(hit[key] == value for key, value in source.items())
                                   for hit in filtered["matches"])
                        rows[probe_id + "-pre"] = rated(filtered["matches"], claims, allowed, verify_hit)
                else:
                    assert all(hit["filename"] in allowed for hit in hits)
            timing = time_searches(search, selected, mode, repeats) if repeats and full else None
            return {"observations": rows, "timing": timing}

        with patch("app.api.knowledge.uuid4", side_effect=[ids[name] for name in documents]):
            result = evaluate({"documents": documents, "old_versions": {}, "cases": [],
                               "source_labels": labels if production_filter else {}}, folder, None, keyword_trial=trial,
                              production_vector_snapshot=vector_model)
        checks += result["unique_citations_verified"]
        return result["observations"], result["timing"]

    full, timing = run_scope(directory / "full", set(bodies), probes, full=True)
    if production_filter:
        scoped = {probe_id: full[probe_id + "-pre"] for probe_id, *_ in probes}
    else:
        groups = sorted({(product, version) for _, product, version, _, _ in probes})
        scoped = {}
        for index, (product, version) in enumerate(groups):
            selected = [probe for probe in probes if probe[1:3] == (product, version)]
            observations, _ = run_scope(directory / f"scope-{index}", select_documents(editions, product, version), selected, full=False)
            scoped.update(observations)
    rows = []
    for probe_id, product, version, query, claims in probes:
        allowed_names = sorted(select_documents(editions, product, version))
        rows.append({"id": probe_id, "product": product, "sourceEdition": version, "query": query,
                     "allowedFiles": allowed_names, "scopeStatus": "present" if allowed_names else "missing",
                     "claims": len(claims), "unfiltered": full[probe_id], "filter_top3": full[probe_id + "-late"],
                     "pre_scoped": scoped[probe_id]})
    summary = {mode: {
        "claimsFound": sum(len(row[mode]["claimRanks"]) for row in rows),
        "fullyCoveredProbes": sum(len(row[mode]["claimRanks"]) == row["claims"] for row in rows if row["claims"]),
        "outOfScopeCandidates": sum(not hit["sourceEditionAllowed"] for row in rows for hit in row[mode]["hits"]),
        "positiveProbesWithWrongEdition": sum(any(editions[hit["filename"]][0] == row["product"]
            and not hit["sourceEditionAllowed"] for hit in row[mode]["hits"]) for row in rows if row["claims"]),
        "missingEditionProbesWithCandidates": sum(bool(row[mode]["hits"]) for row in rows if row["scopeStatus"] == "missing"),
    } for mode in MODES}
    return {"mergeFileFirst": merge_first, "uniqueCitationsVerifiedAcrossScopes": checks, "summary": summary,
            **({"timing": timing} if timing else {}), "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formal", type=Path)
    parser.add_argument("calibration", type=Path)
    parser.add_argument("equivalence", type=Path)
    parser.add_argument("--production-filter", action="store_true")
    parser.add_argument("--vector-model", type=Path, help="Local model snapshot for the production Chroma path")
    parser.add_argument("--timing-repeats", type=int, default=0, help="Time each route after one warm-up pass")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.vector_model and not args.production_filter:
        parser.error("--vector-model requires --production-filter")
    if not 0 <= args.timing_repeats <= 50 or args.timing_repeats and not args.production_filter:
        parser.error("--timing-repeats takes 0 through 50 and requires --production-filter when nonzero")
    formal = json.loads((args.formal / "manifest.json").read_bytes())
    calibration = json.loads(args.calibration.read_bytes())
    assert all(document in formal["documents"] for document in calibration["documents"])
    probes = make_probes(formal, calibration, json.loads(args.equivalence.read_bytes()))
    bodies, editions = {}, {}
    for document in formal["documents"]:
        name = document["file"]
        label = LABELLED_FILE.fullmatch(name)
        assert label, name
        data = (args.formal / "corpus" / name).read_bytes()
        assert sha256(data).hexdigest() == document["sha256"], name
        bodies[name] = data.decode()
        editions[name] = label.groups()
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0"}):
        with TemporaryDirectory(prefix="asterism-version-scope-") as temp:
            runs = []
            for index, first in enumerate(MERGE_FILES):
                directory = Path(temp) / str(index)
                directory.mkdir()
                runs.append(replay(bodies, editions, probes, directory, first, production_filter=args.production_filter,
                                   vector_model=args.vector_model, repeats=args.timing_repeats))
    for run in runs:
        assert run["summary"]["pre_scoped"]["outOfScopeCandidates"] == 0
        assert run["summary"]["pre_scoped"]["missingEditionProbesWithCandidates"] == 0
    implementation = "production_vector" if args.vector_model else "production_keyword" if args.production_filter else "isolated_corpus"
    result = {"externalCalls": 0, "candidateLimit": LIMIT, "holdoutQueriesRun": 0, "documents": formal["documents"],
              "preFilterImplementation": implementation,
              **({"vectorModel": "BAAI/bge-small-zh-v1.5", "vectorRevision": args.vector_model.name} if args.vector_model else {}),
              "positiveProbes": sum(bool(probe[4]) for probe in probes), "probes": len(probes),
              "claims": sum(len(probe[4]) for probe in probes), "runs": runs}
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps([run.get("timing", run["summary"]) for run in runs], ensure_ascii=False))


if __name__ == "__main__":
    main()
