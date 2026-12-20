"""Check whether the simpler SQL path can handle queries without a multi-word fallback."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unicodedata import normalize
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_query_formatting import query_forms
from app.schemas.retrieval import normalized
from app.services.knowledge import document_query, fallback_term_candidate
from app.services.knowledge_keyword_search import QUALIFIED_API, standalone_go_api


def narrow_route(query):
    terms = document_query(normalized(query))[1]
    return (sum(fallback_term_candidate(term) for term in terms) >= 2
            or bool(QUALIFIED_API.search(normalize("NFKC", query))))


def zero_eligible_route(query):
    terms = document_query(normalized(query))[1]
    return (len(terms) > 1 and any(fallback_term_candidate(term) for term in terms)
            or bool(QUALIFIED_API.search(normalize("NFKC", query))))


def baseline_route(query):
    if len(document_query(normalized(query))[1]) > 1:
        return True
    named = normalize("NFKC", query)
    return bool(QUALIFIED_API.search(named) or standalone_go_api(named))


def check_evidence(rows, search, verify, *, variants, candidate):
    totals = Counter()
    mismatches = []
    for case, query, _, scope in rows:
        forms = {query}
        if variants:
            forms.update(query_forms(query).values())
            forms.update(query_forms(query, embedded=True).values())
        for form in sorted(forms):
            with patch("app.api.knowledge.needs_combined_keyword_search", side_effect=baseline_route):
                current = search(form, True, source=scope, language_hints=True)
            with patch("app.api.knowledge.needs_combined_keyword_search", side_effect=candidate):
                narrow = search(form, True, source=scope, language_hints=True)
            for result in (current, narrow):
                for hit in result["matches"]:
                    verify(hit)
                    assert all(hit.get(field) == value for field, value in scope.items())
            totals.update(requests=1,
                          rawRouteChanged=int(baseline_route(form) != candidate(form)),
                          exactResponses=int(current == narrow))
            if current != narrow:
                def brief(result):
                    return {"mode": result.get("retrieval"), "scope": result.get("source_scope"),
                            "languages": result.get("language_hints"),
                            "hits": [[hit["filename"], hit["start_line"], hit["chunk"]] for hit in result["matches"]]}

                mismatches.append({"id": case, "query": form, "scope": scope, "old": brief(current), "new": brief(narrow)})
    return {"totals": totals, "mismatches": mismatches}


def synthetic():
    go = {"source_product": "go", "source_release": "1.25"}
    pg = {"source_product": "postgresql", "source_release": "17"}
    documents = {
        "go-dock-1.25.md": "# Package dock\n## type Handle\nA steering handle."
                           "\n## func (*Handle) Pull\nPull moves the steering device.",
        "pg-test.md": "# Guide\n## FOR SHARE\nFOR SHARE permits row locking."
                      "\n## backup-locks\nState key state_latch is set after restart.",
        "shortcut.md": "# Short option\nSpecify -x and 12 instead of the static key.",
    }
    queries = [("mixed-symbol", "dock.Handle.Pull at", {}),
               ("scoped-lower", "dock.handle ()", go),
               ("scoped-case", "dock.Handle ()", go),
               ("embedded-api", "from dock.Handle", go),
               ("scoped-title", "FOR SHARE", pg),
               ("technical-numbers", "12 state_latch", pg),
               ("punctuation", "-x 12", {}),
               ("short-terms", "is at on", {}),
               ("regular-combined", "backup locks device", {}),
               ("required-stage-existing-hints", "which state_latch", pg)]
    return ({"documents": documents, "old_versions": {}, "cases": [],
             "source_labels": {"go-dock-1.25.md": go, "pg-test.md": pg}},
            [((label, "control"), query, [], source) for label, query, source in queries])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--contrast", required=True, type=Path)
    parser.add_argument("--zero-eligible", action="store_true")
    parser.add_argument("--verify-production", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest, fingerprints = load_corpus_and_queries(args)
    input_data = args.contrast.read_bytes()
    contrast = json.loads(input_data)
    assert contrast["manifestSha256"] == manifest
    groups["contrast"] = [((case["id"], "contrast"), case["query"], case["claims"], case["scope"])
                          for case in contrast["cases"]]
    if args.verify_production:
        from app.services.knowledge_keyword_search import needs_combined_keyword_search
        candidate = needs_combined_keyword_search
    else:
        candidate = zero_eligible_route if args.zero_eligible else narrow_route
    with (patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "1", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}),
          TemporaryDirectory() as temp):
        archive, controls = (Path(temp) / group for group in ("archive", "controls"))
        archive.mkdir()
        controls.mkdir()
        with patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result = {"archive": evaluate(fixture, archive, None, keyword_trial=lambda _, search, verify: {
                name: check_evidence(rows, search, verify, variants=True, candidate=candidate) for name, rows in groups.items()})}
        fixture, rows = synthetic()
        with patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
            result["controls"] = evaluate(fixture, controls, None, keyword_trial=lambda _, search, verify:
                                          check_evidence(rows, search, verify, variants=True, candidate=candidate))
    result.update(externalCalls=0, manifestSha256=manifest, candidate=candidate.__name__,
                  fingerprints={**fingerprints, "contrast": sha256(input_data).hexdigest()})
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({name: result["archive"][name]["totals"] for name in groups} |
                     {"controls": result["controls"]["totals"]}))


if __name__ == "__main__":
    main()
