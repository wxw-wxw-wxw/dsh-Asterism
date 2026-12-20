"""Separate evidence explaining a missing recorded value from topical-only results."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


def read(path):
    data = path.read_bytes()
    return json.loads(data), sha256(data).hexdigest()


def audit(passages, cases, verify, first, scores, surface):
    by_location = {}
    for hit in passages:
        location = hit["filename"], hit["start_line"]
        assert location not in by_location, "This small corpus has unique line starts"
        by_location[location] = hit
    score_rows = {(row["id"], row["form"]): row for row in scores["rows"]}
    surface_rows = {(row["id"], row["form"]): row for row in surface["rows"]}
    totals = defaultdict(Counter)
    checked = []
    for row in first["rows"]:
        case, form = row["id"], row["form"]
        if case not in cases:
            continue
        assert row["expected"] == score_rows[case, form]["expected"] == surface_rows[case, form]["expected"] == 0
        claim = cases[case]
        if claim:
            assert sum(supports(claim, hit) for hit in passages) == 1, case
        prior, vector = row["results"], score_rows[case, form]
        threshold = scores["calibrated"][form]["score_only"]["score"]
        options = {name: [tuple(ref[:2]) for ref in prior[name]["refs"]]
                   for name in ("default_keyword", "combined_keyword", "chroma_vector")}
        assert options["chroma_vector"] == [(hit["file"], hit["line"]) for hit in vector["hits"]]
        options["score_gate"] = [(hit["file"], hit["line"]) for hit in vector["hits"] if hit["score"] >= threshold]
        agreement = surface_rows[case, form]["arms"]["consensus_top_three"]["results"]
        options["consensus"] = [tuple(ref[:2]) for ref in agreement]
        result = {"id": case, "form": form, "explicitAbsenceInCorpus": claim, "arms": {}}
        for arm, locations in options.items():
            matches = []
            for location in locations:
                hit = by_location[location]
                verify(hit)
                matches.append(bool(claim and supports(claim, hit)))
            supported = any(matches)
            totals[form, arm].update(queries=1, withExplicitAbsence=int(bool(claim)),
                                    retrievedExplicitAbsence=int(supported),
                                    firstExplicitAbsence=int(bool(matches and matches[0])),
                                    passageCount=len(matches), supportingPassages=sum(matches),
                                    topicalOrUnverifiedPassages=len(matches) - sum(matches),
                                    corpusSilentWithCandidates=int(not claim and bool(matches)))
            result["arms"][arm] = {"support": supported, "results": [(*item, matches[i]) for i, item in enumerate(locations)]}
        checked.append(result)
    summary = {}
    for (form, arm), stats in totals.items():
        summary.setdefault(form, {})[arm] = stats
    return {"summary": summary, "cases": checked}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("fixture", "annotations", "baseline", "scores", "surface", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    manifest, digest = read(args.fixture)
    annotations, annotation_digest = read(args.annotations)
    assert annotations["baseFixtureSha256"] == digest
    baselines = [read(path) for path in (args.baseline, args.scores, args.surface)]
    assert all(report["fixtureSha256"] == digest for report, _ in baselines)
    expected = annotations["cases"]
    assert set(expected) == {case["id"] for case in manifest["cases"] if not case["claims"]}
    documents = manifest["documents"]
    with (TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=document_ids(documents))):
        report = evaluate({"documents": documents, "old_versions": {}, "cases": []}, Path(temp), None,
                          keyword_trial=lambda passages, _, verify:
                          audit(passages, expected, verify, *(item[0] for item in baselines)))
    report.update(suite=annotations["suite"], fixtureSha256=digest, annotationSha256=annotation_digest,
                  inputSha256=dict(zip(("baseline", "scores", "surface"), (item[1] for item in baselines), strict=True)),
                  externalCalls=0)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report["summary"]))


if __name__ == "__main__":
    main()
