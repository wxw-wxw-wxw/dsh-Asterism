"""Compare source-language search wording using fixed questions and one lookup per arm."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


ARMS = ("original", "english", "english_only_source", "two_query_union")


def evaluate_cases(cases, passages, search, verify):
    output = []
    totals = {arm: Counter() for arm in ARMS}
    for case in cases:
        query, translated, claims, scope = (case[key] for key in ("query", "english", "claims", "scope"))
        assert all(any(supports(claim, hit) and all(hit.get(key) == value for key, value in scope.items())
                       for hit in passages) for claim in claims), case["id"]
        original = search(query, True, source=scope, language_hints=True)
        english = search(translated, True, source=scope, language_hints=True)
        language = original.get("language_hints", [])
        assert language == english.get("language_hints", [])
        old, new = original["matches"], english["matches"]
        original_ids = {hit["citation_id"] for hit in old}
        projected = {"original": old, "english": new, "english_only_source": new if language == ["en"] else old,
                     "two_query_union": old + [hit for hit in new if hit["citation_id"] not in original_ids]}
        outcomes = {}
        for arm, hits in projected.items():
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            matched = [[n for n, claim in enumerate(claims) if supports(claim, hit)] for hit in hits]
            found = {item for support in matched for item in support}
            totals[arm].update(covered=len(found), first=int(bool(matched and matched[0])), passages=len(hits),
                               negativeWithCandidates=int(not claims and bool(hits)),
                               negativePassages=0 if claims else len(hits),
                               negativeNew=0 if claims else sum(hit["citation_id"] not in original_ids for hit in hits))
            outcomes[arm] = {"facts": sorted(found), "hits": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
        output.append({"id": case["id"], "query": query, "english": translated, "scope": scope, "languages": language,
                       "expectedFacts": len(claims), "originalMode": original["retrieval"]["mode"],
                       "englishMode": english["retrieval"]["mode"], "arms": outcomes})
    return {"queries": len(cases), "factsExpected": sum(len(case["claims"]) for case in cases),
            "arms": {arm: dict(total) for arm, total in totals.items()}, "rows": output}


def run(fixture, cases, regression, directory):
    result = {}
    for setting in ("0", "1"):
        with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}),
              patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
            result[setting] = evaluate(fixture, directory(setting), None, keyword_trial=lambda passages, search, verify:
                                       {"contrast": evaluate_cases(cases, passages, search, verify),
                                        "serialization": evaluate_cases(regression, passages, search, verify)})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--contrast", required=True, type=Path)
    parser.add_argument("--translations", required=True, type=Path)
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    contrast_file = args.contrast.read_bytes()
    translations_file = args.translations.read_bytes()
    contrast = json.loads(contrast_file)
    translations = json.loads(translations_file)
    assert contrast["manifestSha256"] == manifest_hash and sha256(contrast_file).hexdigest() == translations["baseCasesSha256"]
    cases = contrast["cases"]
    assert set(translations["englishQueries"]) == {case["id"] for case in cases}
    for case in cases:
        case["english"] = translations["englishQueries"][case["id"]]
        if "Bridgequartz" in case["query"]:
            assert "Bridgequartz" in case["english"]
    _, query, claims, scope = next(row for row in groups["development"] if row[0] == ("f-x02", "A") and "40001" in row[1])
    serialization = [{"id": "f-x02-A-isolation", "query": query, "scope": scope, "claims": claims[:1],
                      "english": "SERIALIZABLE 40001 transaction retry Go PostgreSQL"}]

    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp:
        root = Path(temp)

        def trial_root(setting):
            path = root / setting
            path.mkdir()
            return path

        report = run(fixture, cases, serialization, trial_root)
        control_fixture = {"documents": {"z.md": "# 石青维护\n石青开关 重试 延迟设为十九秒。",
                                         "english.md": "# Operator manual\nThe recovery job may check the platform."},
                           "old_versions": {}, "cases": []}
        control = [{"id": "mixed-library-zh-original", "query": "石青开关 重试 延迟", "scope": {},
                    "english": "Stoneslate switch retry delay", "claims": [{"file": "z.md", "contains": "延迟设为十九秒"}]}]
        with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1"}), patch(
                "app.api.knowledge.uuid4", side_effect=document_ids(control_fixture["documents"])):
            report["mixedSource"] = evaluate(control_fixture, trial_root("mixed"), None, keyword_trial=lambda passages, search, verify:
                                             evaluate_cases(control, passages, search, verify))
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints={**fingerprints,
                  "contrast": sha256(contrast_file).hexdigest(), "translations": sha256(translations_file).hexdigest()})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({mode: report[mode]["contrast"]["arms"] for mode in ("0", "1")}))


if __name__ == "__main__":
    main()
