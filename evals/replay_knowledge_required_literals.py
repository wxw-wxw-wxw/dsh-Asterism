"""Evaluate explicit literal requirements before candidate selection, in temporary databases only."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from sqlalchemy import or_

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.models.knowledge import KnowledgeChunk, KnowledgeVersion
from app.schemas.retrieval import normalized
from app.services import knowledge_keyword_search


ARMS = ("current", "require_body", "require_body_or_filename")
EDITION = {"source_product": "postgresql", "source_release": "17"}


def pattern(literal):
    value = r"\s+".join(map(re.escape, normalized(literal).split()))
    return rf"(?<![a-z0-9_]){value}(?![a-z0-9_])"


def apply_requirements(original, literals, *, allow_filename):
    conditions = []
    for literal in literals:
        expression = pattern(literal)
        body = KnowledgeChunk.search_text.regexp_match(expression)
        conditions.append(or_(body, KnowledgeVersion.search_name.regexp_match(expression)) if allow_filename else body)

    def select_scoped(statement, source):
        return original(statement, source).where(*conditions)

    return select_scoped


def controls(fixture):
    body = "Ridgequartz ROW SHARE production sampling interval is forty-three seconds."
    title_only = "The audit stream publishes each advisory lock event within five seconds."
    two_literals = "Amberhaven uses the LATCH_RETRY_LIMIT setting with six additional attempts."
    fixture["documents"].update({
        "ridgequartz-runbook.md": "# Scheduling\n" + body,
        "ridgequartz-operations.md": "# Audit guide\n" + title_only,
        "ridgequartzbackup-runbook.md": "# Backup scope\nRidgequartzBackup ROW SHARE production sampling interval is one second.",
        "bridgequartz-archive.md": "# Archived deployment\nBridgequartz ROW SHARE actual acquisition count was sixteen yesterday.",
        "amberhaven-operations.md": "# Job policy\n" + two_literals,
        "amberhaven-cache.md": "# Separate settings\nAmberhaven CACHE_RETRY_LIMIT production attempts may be increased.",
    })
    fixture["source_labels"].update({name: {**EDITION, "source_release": "16" if name == "bridgequartz-archive.md" else "17"}
                                     for name in fixture["documents"] if name not in fixture["source_labels"]})

    def case(name, query, required, file=None, phrase=None):
        return {"id": name, "query": query, "scope": EDITION, "required": required,
                "claims": [{"file": file, "contains": phrase}] if file else []}

    return [
        case("current-runbook", "ROW SHARE Ridgequartz sampling interval 生产设置", ["Ridgequartz"], "ridgequartz-runbook.md", body),
        case("project-in-filename", "advisory lock Ridgequartz audit stream 发布延迟", ["Ridgequartz"], "ridgequartz-operations.md", title_only),
        case("two-explicit-literals", "Amberhaven LATCH_RETRY_LIMIT production attempts 上限", ["Amberhaven", "LATCH_RETRY_LIMIT"],
             "amberhaven-operations.md", two_literals),
        case("unrelated-substring", "RidgequartzBack ROW SHARE sampling interval 当前", ["RidgequartzBack"]),
        case("missing-exact-setting", "Amberhaven DISPATCH_RETRY_LIMIT attempts 实际配置", ["Amberhaven", "DISPATCH_RETRY_LIMIT"]),
        case("wrong-release-only", "ROW SHARE Bridgequartz actual count yesterday", ["Bridgequartz"]),
    ]


def replay(cases, passages, search, verify, verify_production):
    totals = {arm: Counter(facts=0, negativePassages=0, negativeNew=0, passages=0) for arm in ARMS}
    output = []
    original_scoped_select = knowledge_keyword_search.current_chunks
    for case in cases:
        query, scope, claims, literals = (case[key] for key in ("query", "scope", "claims", "required"))
        assert all(any(supports(claim, hit) and all(hit.get(key) == value for key, value in scope.items())
                       for hit in passages) for claim in claims)
        baseline = search(query, True, source=scope)["matches"]
        projection = {"current": baseline}
        for arm in ARMS[1:]:
            if literals:
                filtered = apply_requirements(original_scoped_select, literals, allow_filename=arm.endswith("filename"))
                with patch("app.services.knowledge_keyword_search.current_chunks", filtered):
                    projection[arm] = search(query, True, source=scope)["matches"]
            else:
                projection[arm] = baseline
        if verify_production and literals:
            actual = search(query, True, source=scope, required_terms=literals)["matches"]
            assert actual == projection["require_body_or_filename"], (case["id"], actual)
        rows = {}
        for arm, hits in projection.items():
            facts = {n for n, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
                if arm != "current":
                    assert all(re.search(pattern(term), normalized(hit["text"])) or (
                        arm.endswith("filename") and re.search(pattern(term), normalized(hit["filename"]))) for term in literals)
            totals[arm].update(facts=len(facts), passages=len(hits), negativePassages=0 if claims else len(hits),
                               negativeNew=0 if claims else sum(hit not in baseline for hit in hits))
            rows[arm] = {"facts": sorted(facts), "references": [[hit["filename"], hit["start_line"], hit["end_line"]] for hit in hits]}
        output.append({"id": case["id"], "query": query, "required": literals, "scope": scope,
                       "expectedFacts": len(claims), "arms": rows})
    return {"cases": len(cases), "expectedFacts": sum(len(case["claims"]) for case in cases), "arms": totals, "rows": output}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--contrast", required=True, type=Path)
    parser.add_argument("--verify-production", action="store_true")
    args = parser.parse_args()
    fixture, _, manifest_hash, fingerprints = load_corpus_and_queries(args)
    contrast_bytes = args.contrast.read_bytes()
    contrast = json.loads(contrast_bytes)
    assert contrast["manifestSha256"] == manifest_hash
    cases = [{**case, "required": ["Bridgequartz"] if "Bridgequartz" in case["query"] else []} for case in contrast["cases"]]
    runbooks = controls(fixture)
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify: {
            "contrast": replay(cases, passages, search, verify, args.verify_production),
            "runbooks": replay(runbooks, passages, search, verify, args.verify_production)})
    report.update(externalCalls=0, manifestSha256=manifest_hash, fingerprints={**fingerprints, "contrast": sha256(contrast_bytes).hexdigest()})
    if args.verify_production:
        report["productionMatchesPrototype"] = True
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: report[group]["arms"] for group in ("contrast", "runbooks")}))


if __name__ == "__main__":
    main()
