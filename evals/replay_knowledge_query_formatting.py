"""Measure evidence stability when the same search words are formatted as a list."""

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


def query_forms(query, embedded=False, wide=False):
    words = query.split()
    if wide:
        return {"fullwidth_comma": "，".join(words)} if len(words) >= 2 else {}
    if embedded:
        if len(words) < 2 or "`" in query:
            return {}
        first, *rest = words
        return {"first_code_word": " ".join([f"`{first}`", *rest]),
                "each_code_word": " ".join(f"`{word}`" for word in words),
                "tail_code_phrase": f"{first} `{' '.join(rest)}`"}
    formatted = {"inline_code": f"`{query}`"} if "`" not in query else {}
    if len(words) >= 2:
        formatted["comma_list"] = ", ".join(words)
        formatted["cjk_list"] = "、".join(words)
    return formatted


def replay(groups, search, verify, *, embedded=False, wide=False):
    report = {}
    for group, rows in groups.items():
        totals = {}
        changes = []
        for case_id, query, claims, scope in rows:
            plain = search(query, True, source=scope)
            for form, alternate in query_forms(query, embedded, wide).items():
                formatted = search(alternate, True, source=scope)
                matches = formatted["matches"]
                original = plain["matches"]
                formatted_ids = [hit["citation_id"] for hit in matches]
                original_ids = [hit["citation_id"] for hit in original]
                facts, baseline = (
                    {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
                    for hits in (matches, original)
                )
                for hit in matches:
                    verify(hit)
                    assert all(hit.get(key) == value for key, value in scope.items()), case_id

                total = totals.setdefault(form, Counter())
                total.update(queries=1, sameOrder=int(formatted_ids == original_ids),
                             originalFacts=len(baseline), formattedFacts=len(facts),
                             lost=len(baseline - facts), gained=len(facts - baseline),
                             originalNoAnswer=0 if claims else len(original),
                             formattedNoAnswer=0 if claims else len(matches),
                             originalEmpty=int(not original), formattedEmpty=int(not matches))
                if not matches:
                    total.update(emptyFallbackFacts=len(baseline), emptyFallbackNegative=0 if claims else len(original))
                if formatted_ids != original_ids:
                    changes.append({"id": case_id, "form": form, "plain": query, "formatted": alternate,
                                    "scope": scope, "expectedFacts": len(claims), "originalFacts": sorted(baseline),
                                    "formattedFacts": sorted(facts), "originalMode": plain["retrieval"]["mode"],
                                    "formattedMode": formatted["retrieval"]["mode"],
                                    "originalRefs": [[hit["filename"], hit["start_line"]] for hit in original],
                                    "formattedRefs": [[hit["filename"], hit["start_line"]] for hit in matches]})
        report[group] = {"totals": totals, "changes": changes}
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--contrast", type=Path, required=True)
    parser.add_argument("--check-before", type=Path)
    forms = parser.add_mutually_exclusive_group()
    forms.add_argument("--embedded", action="store_true")
    forms.add_argument("--wide", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest_hash, fingerprints = load_corpus_and_queries(args)
    raw_contrast = args.contrast.read_bytes()
    contrast = json.loads(raw_contrast)
    assert contrast["manifestSha256"] == manifest_hash
    groups["contrast"] = [(case["id"], case["query"], case["claims"], case["scope"]) for case in contrast["cases"]]

    def trial(_, search, verify):
        modes = {}
        for setting in ("0", "1"):
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                modes[setting] = replay(groups, search, verify, embedded=args.embedded, wide=args.wide)
        return modes

    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}),
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])), TemporaryDirectory() as temp):
        result = evaluate(fixture, Path(temp), None, keyword_trial=trial)
    result.update(manifestSha256=manifest_hash, fingerprints={**fingerprints, "contrast": sha256(raw_contrast).hexdigest()},
                  externalCalls=0)
    if args.check_before:
        before_data = args.check_before.read_bytes()
        before = json.loads(before_data)
        assert before["manifestSha256"] == manifest_hash and before["fingerprints"] == result["fingerprints"]
        for mode in ("0", "1"):
            for group in groups:
                new, old = result[mode][group]["totals"], before[mode][group]["totals"]
                for form in new:
                    for key in ("queries", "originalFacts", "originalNoAnswer", "originalEmpty"):
                        assert new[form][key] == old[form][key], (mode, group, form, key)
                    assert new[form]["lost"] <= old[form]["lost"], (mode, group, form)
                    if args.embedded:
                        # Embedded fallback keeps raw nonempty results and may recover the corresponding unformatted results.
                        limit = old[form]["formattedNoAnswer"] + old[form]["emptyFallbackNegative"]
                    else:
                        limit = new[form]["originalNoAnswer"]
                    assert new[form]["formattedNoAnswer"] <= limit, (mode, group, form)
        result["beforeSha256"] = sha256(before_data).hexdigest()
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    for mode in ("0", "1"):
        overall = {}
        for data in result[mode].values():
            for form, counts in data["totals"].items():
                overall.setdefault(form, Counter()).update(counts)
        print(json.dumps({mode: overall}))


if __name__ == "__main__":
    main()
