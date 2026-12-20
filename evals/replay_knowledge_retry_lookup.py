"""Compare a retry-term rewrite with a source-verified SQLSTATE rescue."""

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unicodedata import normalize
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids


ARMS = ("current", "rewrite", "verified_section", "verified_ranked_section")
CODE = re.compile(r"[0-9][0-9A-Z]{4}")
IDENTIFIER = re.compile(r"[A-Z][A-Z0-9_]{4,}")
RETRY = re.compile(r"\bretr(?:y(?:ing)?|ies|ied)\b")
SECTION_HOPS = 3


def probe_terms(query):
    return tuple(dict.fromkeys(part.strip("`?!。！") for part in normalize("NFKC", query).split()))


def verified_suggestion(query, current, passages, prefer_ranked=False):
    terms = probe_terms(query)
    codes = [term.lower() for term in terms if CODE.fullmatch(term)]
    identifiers = [term.lower() for term in terms if IDENTIFIER.fullmatch(term)]
    if len(codes) != 1 or len(identifiers) != 1 or "重试" not in terms or current["retrieval"]["mode"] == "exact":
        return None
    identifier = re.compile(rf"\b{re.escape(identifiers[0])}\b")
    state = re.compile(rf"\bsqlstate\b[^.\n;]{{0,40}}\b{re.escape(codes[0])}\b")

    def key(hit):
        return hit["document_id"], hit["version"], hit["section"], hit["page"]

    def action(body):
        return bool(identifier.search(body) and RETRY.search(body))

    evidence = defaultdict(list)
    editions = set()
    candidates = []
    for hit in passages:
        body = normalize("NFKC", hit["text"]).casefold()
        if hit["section"] and identifier.search(body):
            if state.search(body):
                evidence[key(hit)].append(hit["chunk"])
                editions.add((hit.get("source_product"), hit.get("source_release")))
            if action(body):
                candidates.append(hit)
    if len(evidence) == 1:
        section = next(iter(evidence))
    elif (prefer_ranked and len(editions) == 1 and all(next(iter(editions)))
          and len({item[0] for item in evidence}) == len(evidence)):
        # Multiple reference pages for one edition may repeat a code. Require exactly one already-ranked section.
        ranked = {key(hit) for hit in current["matches"] if key(hit) in evidence}
        if len(ranked) != 1:
            return None
        section = ranked.pop()
    else:
        return None
    markers = evidence[section]
    if any(key(hit) == section and action(normalize("NFKC", hit["text"]).casefold()) for hit in current["matches"]):
        return None
    candidates = [(min(abs(hit["chunk"] - marker) for marker in markers), hit["chunk"], hit)
                  for hit in candidates if key(hit) == section]
    closest = min(candidates, default=None)
    return closest[2] if closest and closest[0] <= SECTION_HOPS else None


def replay(rows, passages, search, verify):
    claim_counts = {turn: len(claims) for turn, _, claims, _ in rows}
    coverage = {arm: defaultdict(set) for arm in ARMS}
    totals = {arm: Counter() for arm in ARMS}
    changes = []
    for turn, query, claims, scope in rows:
        current = search(query, True, source=scope, language_hints=True)
        parts = probe_terms(query)
        rewritten_query = " ".join("retry" if part == "重试" else part for part in parts)
        rewritten = search(rewritten_query, True, source=scope, language_hints=True) if "重试" in parts else current
        allowed = [hit for hit in passages if all(hit.get(key) == value for key, value in scope.items())]
        candidate = verified_suggestion(query, current, allowed)
        ranked_candidate = verified_suggestion(query, current, allowed, prefer_ranked=True)
        old = current["matches"]
        by_arm = {"current": old, "rewrite": rewritten["matches"],
                  "verified_section": old[:2] + [candidate] if candidate else old,
                  "verified_ranked_section": old[:2] + [ranked_candidate] if ranked_candidate else old}
        row = {}
        for arm, hits in by_arm.items():
            for hit in hits:
                verify(hit)
                assert all(hit.get(key) == value for key, value in scope.items())
            assert len(hits) <= 3 and len({hit["citation_id"] for hit in hits}) == len(hits)
            matched = {index for index, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
            coverage[arm][turn].update(matched)
            totals[arm].update(passages=len(hits), bytes=sum(len(hit["text"].encode()) for hit in hits),
                               negativeQueries=int(not claims and bool(hits)), negativePassages=0 if claims else len(hits),
                               negativeNewPassages=0 if claims else sum(hit not in old for hit in hits))
            row[arm] = {"claims": sorted(matched), "references": [[hit["filename"], hit["start_line"], hit["end_line"]]
                                                                 for hit in hits]}
        if "重试" in parts or any(value != row["current"] for value in row.values()):
            changes.append({"id": turn[0], "arm": turn[1], "query": query, "scope": scope,
                            "expectedClaims": len(claims), "results": row})
    return {"queries": len(rows), "expectedClaims": sum(claim_counts.values()), "changes": changes, "arms": {
        arm: {**totals[arm], "claimsFound": sum(map(len, coverage[arm].values())),
              "claimsLost": sum(len(found - coverage[arm][turn]) for turn, found in coverage["current"].items())}
        for arm in ARMS}}


def controls():
    scope = {"source_product": "postgresql", "source_release": "17"}
    old_scope = {**scope, "source_release": "16"}
    next_scope = {**scope, "source_release": "18"}
    backing = "A synthetic trace documents the state without assigning an environment policy. " * 16
    action = "ORBITFAULT applications must retry the entire publication."
    docs = {
        "orbit-17.md": f"# Actual failure\nORBITFAULT reports SQLSTATE '71B02'.\n{backing}\n{action}",
        "orbit-16.md": f"# Historical failure\nORBITFAULT reports SQLSTATE '71B01'.\n{backing}\nORBITFAULT applications must retry after reconnecting.",
        "orbit-18.md": f"# New failure\nORBITFAULT reports SQLSTATE '71B02'.\n{backing}\nORBITFAULT clients retry after the leadership change.",
        "unrelated-17.md": f"# Different sections\n## Fault\nSUNBURST reports SQLSTATE 81B02.\n## Recovery\nSUNBURST applications should retry the entire operation.",
        "ambiguous-17.md": "# A\nTWINSTATE reports SQLSTATE 91B01 on reads.\n## B\nTWINSTATE reports SQLSTATE 91B01 on writes.\nTWINSTATE callers should retry.",
        "numeric-17.md": "# An example\nORBITFAULT example log number 71B03. ORBITFAULT callers should retry.",
        "chinese-17.md": "# 本地手册\n本地向导 失败策划 重试 应等待用户确认。",
    }
    fixture = {"documents": docs, "old_versions": {}, "cases": [], "source_labels": dict.fromkeys(docs, scope)}
    fixture["source_labels"].update({"orbit-16.md": old_scope, "orbit-18.md": next_scope})
    expected = {"file": "orbit-17.md", "contains": action}
    cases = [
        ("documented_code", "ORBITFAULT 71B02 重试 操作", [expected], scope),
        ("unknown_code", "ORBITFAULT 79B99 重试 操作", [], scope),
        ("other_release", "ORBITFAULT 71B01 重试 操作", [], scope),
        ("undecided_release", "ORBITFAULT 71B02 重试 操作", [], {}),
        ("wrong_section", "SUNBURST 81B02 重试 操作", [], scope),
        ("ambiguous_code", "TWINSTATE 91B01 重试 操作", [], scope),
        ("plain_number", "ORBITFAULT 71B03 重试 操作", [], scope),
        ("native_chinese", "本地向导 失败策划 重试", [{"file": "chinese-17.md", "contains": "等待用户确认"}], {}),
    ]
    return fixture, [((name, "control"), query, claims, source) for name, query, claims, source in cases]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, groups, manifest, fingerprints = load_corpus_and_queries(args)
    flags = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}
    # Reproduce the keyword baseline from before the later Go declaration tie-break.
    with patch.dict(os.environ, flags), patch("app.services.knowledge_keyword_search.exact_go_symbol", return_value=None):
        with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = evaluate(fixture, Path(temp), None, keyword_trial=lambda passages, search, verify: {
                group: replay(rows, passages, search, verify) for group, rows in groups.items()})
        control_fixture, control_rows = controls()
        stable_ids = document_ids(control_fixture["documents"])
        with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=stable_ids):
            result["controls"] = evaluate(control_fixture, Path(temp), None, keyword_trial=lambda passages, search, verify:
                                          replay(control_rows, passages, search, verify))
    result.update(externalCalls=0, manifestSha256=manifest, fingerprints=fingerprints)
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({group: {arm: entry["claimsFound"] for arm, entry in result[group]["arms"].items()}
                      for group in (*groups, "controls")}))


if __name__ == "__main__":
    main()
