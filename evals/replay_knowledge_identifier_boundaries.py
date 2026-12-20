"""Test whether whole configuration keys improve phrase ranking without suppressing evidence."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import add_archive_arguments, load_corpus_and_queries, supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from app.schemas.retrieval import normalized


CONFIG_KEY = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+){1,5}", re.ASCII)
POLICIES = ("current", "require_keys", "prefer_visible_keys", "rescue_or_preserve")


def configuration_keys(query):
    words = (word.strip("`'\",?!。！") for word in normalized(query).split())
    return sorted({word for word in words if len(word) <= 96 and CONFIG_KEY.fullmatch(word)})


def key_presence(keys, hit):
    body, filename = normalized(hit["text"]), normalized(hit["filename"])
    return sum(any(re.search(rf"(?<![a-z0-9_]){re.escape(key)}(?![a-z0-9_])", value) for value in (body, filename))
               for key in keys)


def replay(groups, passages, search, verify):
    output = {}
    for name, rows in groups.items():
        stats = {policy: Counter() for policy in POLICIES}
        cases = []
        for case_id, query, claims, scope in rows:
            keys = configuration_keys(query)
            if not 1 <= len(keys) <= 3:
                continue
            if name == "runbooks":
                assert all(any(supports(claim, hit) and all(hit.get(k) == v for k, v in scope.items())
                               for hit in passages) for claim in claims), case_id
            initial = search(query, True, source=scope)
            restricted = search(query, True, source=scope, required_terms=keys)
            raw, strict = initial["matches"], restricted["matches"]
            prioritized = sorted(raw, key=lambda hit: -key_presence(keys, hit))
            raw_ids = [hit["citation_id"] for hit in raw]
            strict_ids = [hit["citation_id"] for hit in strict]
            # Reclaim a place only when none of the original hits contains the complete requested keys.
            rescue = raw
            if strict and not any(key_presence(keys, hit) == len(keys) for hit in raw):
                rescue = [*raw[:2], strict[0]]
            row = {"id": case_id, "query": query, "keys": keys, "scope": scope,
                   "expected": len(claims), "arms": {}, "strictMode": restricted.get("retrieval", {}).get("mode")}
            options = dict(zip(POLICIES, (raw, strict, prioritized, rescue), strict=True))
            for policy, hits in options.items():
                for hit in hits:
                    verify(hit)
                    assert all(hit.get(key) == value for key, value in scope.items())
                facts = {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in hits)}
                first = sum(bool(hits and supports(claim, hits[0])) for claim in claims)
                stats[policy].update(queries=1, expected=len(claims), covered=len(facts), first=first,
                                     negativePassages=0 if claims else len(hits),
                                     fullKeyPassages=sum(key_presence(keys, hit) == len(keys) for hit in hits),
                                     changed=int([hit["citation_id"] for hit in hits] != raw_ids))
                row["arms"][policy] = {"facts": sorted(facts), "first": first,
                                       "hits": [[hit["filename"], hit["start_line"]] for hit in hits]}
            if raw_ids != strict_ids or name == "runbooks":
                cases.append(row)
        output[name] = {"totals": stats, "cases": cases}
    return output


def runbooks():
    pg17 = {"source_product": "postgresql", "source_release": "17"}
    pg16 = {**pg17, "source_release": "16"}
    documents = {
        "relay-manual.md": "On relay startup, set the cache_limit value to thirteen entries.",
        "latch-manual.md": "An emergency reset must clear state_latch and guard_limit before adopting the spare device.",
        "disk_policy-notes.md": "The approval is valid only for the active terminal.",
        "disk-legacy-text.md": "Cold rotations may proceed only after the lock owner signs. Older notes call this storage mode Policy mode.",
        "legacy-only.md": "relay_start can be applied during startup in the older release.",
        "relay-edition17.md": "relay_start_adapter applies on startup. See the cloud configuration.",
        "array-mode.md": "The real array_mode requires a dry run.",
        "array-next.md": "The optional array_mode_safe protects shared volumes during a dry run.",
    }
    for number in range(8):
        documents[f"relay-bridge-{number}.md"] = (
            f"Relay startup sets the cache_limit_override value. It applies to instance {number} only."
            f" The emergency reset of state_latch_parallel and guard_limit_cached creates record {number}."
        )
    cases = [
        ("prefix-competition", "cache_limit relay startup value", "relay-manual.md", "thirteen entries", pg17),
        ("two-complete-keys", "state_latch guard_limit emergency reset", "latch-manual.md", "adopting the spare device", pg17),
        ("filename-only", "disk_policy approval terminal", "disk_policy-notes.md", "valid only for the active terminal", pg17),
        ("different-literal-same-concept", "disk_policy cold rotations lock owner", "disk-legacy-text.md", "only after the lock owner signs", pg17),
        ("version-before-prefix", "relay_start startup", None, None, pg17),
        ("requested-older-key", "relay_start startup", "legacy-only.md", "in the older release", pg16),
        ("first-result-with-complete-key", "array_mode dry run", "array-mode.md", "requires a dry run", pg17),
        ("unknown-key", "cache_expiry upstream delay", None, None, pg17),
    ]
    groups = {"runbooks": [(case, query, [{"file": file, "contains": fact}] if file else [], scope)
                           for case, query, file, fact, scope in cases]}
    fixture = {"documents": documents, "old_versions": {}, "cases": [],
               "source_labels": {name: pg16 if name == "legacy-only.md" else pg17 for name in documents}}
    return fixture, groups


def run(fixture, groups, directory):
    def trial(passages, search, verify):
        by_mode = {}
        for setting in ("0", "1"):
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                by_mode[setting] = replay(groups, passages, search, verify)
        return by_mode

    with patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
        return evaluate(fixture, directory, None, keyword_trial=trial)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    args = parser.parse_args()
    fixture, groups, manifest, fingerprints = load_corpus_and_queries(args)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp:
        root = Path(temp)
        archive_dir, runbook_dir = root / "archive", root / "runbooks"
        archive_dir.mkdir()
        runbook_dir.mkdir()
        result = {"archive": run(fixture, groups, archive_dir), "controls": run(*runbooks(), runbook_dir)}
    result.update(manifestSha256=manifest, fingerprints=fingerprints, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({mode: {name: {group: data["totals"] for group, data in result[name][mode].items()}
                            for name in ("archive", "controls")} for mode in ("0", "1")}))


if __name__ == "__main__":
    main()
