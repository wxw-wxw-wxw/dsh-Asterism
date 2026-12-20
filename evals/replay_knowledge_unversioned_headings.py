"""Compare exact Markdown title promotion on unlabeled notes and archived requests."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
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


POLICIES = ("current", "title_first", "unlabeled_title_first", "unlabeled_title_last", "use_spare_slot")
MARKDOWN_HEADING = re.compile(r"^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$")


def title_key(value):
    return " ".join(normalized(value).split())


def title_catalog(passages):
    headings = defaultdict(list)
    for hit in passages:
        # Index only the physically stored title line, including repeated identical titles.
        if not (hit["filename"].lower().endswith(".md") and hit["section"]):
            continue
        first = hit["text"].partition("\n")[0]
        if heading := MARKDOWN_HEADING.fullmatch(first):
            stored = hit["section"].rsplit(" / ", 1)[-1]
            key = title_key(heading[1])
            if key == title_key(stored) and len(key) >= 4:
                headings[key].append(hit)
    return headings


def promote(hits, heading, *, prefer_first):
    if not heading:
        return hits
    present = [hit for hit in hits if hit["citation_id"] == heading["citation_id"]]
    if prefer_first:
        return [heading, *(hit for hit in hits if hit["citation_id"] != heading["citation_id"])][:3]
    return hits if present else [*hits[:2], heading]


def replay(groups, passages, search, verify):
    catalog = title_catalog(passages)
    result = {}
    for group, queries in groups.items():
        totals = {policy: Counter() for policy in POLICIES}
        changed = []
        for case_id, query, claims, scope in queries:
            if scope:
                continue
            response = search(query, True, source=scope)
            hits = response["matches"]
            headings = catalog.get(title_key(query), ())
            heading = headings[0] if len(headings) == 1 and response.get("retrieval", {}).get("mode") == "exact" else None
            unversioned = heading if heading and not heading.get("source_product") else None
            options = {"current": hits, "title_first": promote(hits, heading, prefer_first=True),
                       "unlabeled_title_first": promote(hits, unversioned, prefer_first=True),
                       "unlabeled_title_last": promote(hits, unversioned, prefer_first=False),
                       "use_spare_slot": promote(hits, unversioned, prefer_first=False) if len(hits) < 3 else hits}
            row = {"id": case_id, "query": query, "matchingTitles": len(headings), "arms": {}}
            original_ids = [hit["citation_id"] for hit in hits]
            same = True
            for policy, selected in options.items():
                for hit in selected:
                    verify(hit)
                facts = {i for i, claim in enumerate(claims) if any(supports(claim, hit) for hit in selected)}
                first = sum(bool(selected and supports(claim, selected[0])) for claim in claims)
                changed_order = [hit["citation_id"] for hit in selected] != original_ids
                same = same and not changed_order
                totals[policy].update(queries=1, expected=len(claims), covered=len(facts), first=first,
                                      negativePassages=0 if claims else len(selected),
                                      changed=int(changed_order))
                row["arms"][policy] = {"facts": sorted(facts), "first": first,
                                       "hits": [[hit["filename"], hit["section"], hit["start_line"]] for hit in selected]}
            if heading or not same or group in {"notes", "transfer"}:
                changed.append(row)
        result[group] = {"totals": totals, "cases": changed}
    return result


def notes():
    documents = {
        "field-manual.md": "# Working notebook\n## Tidal Relay Procedure\nOpen the bypass only when the gauge shows seven marks."
                           "\n## 石青录音巡检\n电平必须先回到负十二分贝。"
                           "\n## Cedar Archive Rotation\nSwitch to the orange tape exactly every fourth run."
                           "\n## Two-person launch\nSee the operational discussion below."
                           "\n## Shared Server\nThis title is reused downstream.",
        "second-manual.md": "# Team notes\n## Shared Server\nFirst check which operator owns this machine.\n"
                            "## Actual launch process\nTwo-person launch requires a sixteen-minute review.\n"
                            "## Rook branch settings\nThe tie-breaker is in the appendix.",
        "procedures-ref.md": "# References\n## Transfer\nRook branch settings Rook branch settings. Flag limits are eighty points.\n"
                             "## Appendix\nShared Server Shared Server requires owner access only.\n"
                             "## Snippets\n```text\n## Fake Syntax Section\n```\nThe snippets are illustrative.",
        "go-labeled.md": "# Published guidance\n## Remote Job\nOfficial Go edition has a separate remote job mechanism.",
        "personal-remote.md": "# Notes\n## Remote Job\nThe terminal starts the process only after a named approval.",
        "oneword.md": "# Scheduling queue\n## Resume\nSee other teammates for details.",
        "oneword-answer.md": "# Execution memo\n## Details\nResume Resume Resume. The only documented delay is two minutes.",
    }
    for index in range(8):
        documents[f"reference-{index}.md"] = (
            f"# Index entry {index}\n## Cross references\nTidal Relay Procedure. Tidal Relay Procedure. "
            "石青录音巡检。石青录音巡检。Cedar Archive Rotation and Cedar Archive Rotation."
        )
    def case(query, file, fact):
        return (query, query, [{"file": file, "contains": fact}], {})

    groups = {"notes": [
        case("Tidal Relay Procedure", "field-manual.md", "gauge shows seven marks"),
        case("石青录音巡检", "field-manual.md", "回到负十二分贝"),
        case("Cedar Archive Rotation", "field-manual.md", "orange tape exactly every fourth run"),
        case("Two-person launch", "second-manual.md", "sixteen-minute review"),
        case("Rook branch settings", "procedures-ref.md", "Flag limits are eighty points"),
        case("Shared Server", "procedures-ref.md", "requires owner access only"),
        case("Remote Job", "personal-remote.md", "only after a named approval"),
        case("Resume", "oneword-answer.md", "documented delay is two minutes"),
        ("missing", "Tidal Relay Procedure unpublished threshold", [], {}),
        ("snippet", "Fake Syntax Section", [], {}),
    ]}
    return {"documents": documents, "old_versions": {}, "cases": [],
            "source_labels": {"go-labeled.md": {"source_product": "go", "source_release": "1.25"}}}, groups


def run(fixture, groups, directory):
    def trial(passages, search, verify):
        modes = {}
        for setting in ("0", "1"):
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": setting}):
                modes[setting] = replay(groups, passages, search, verify)
        return modes

    with patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"])):
        return evaluate(fixture, directory, None, keyword_trial=trial)


def transfer():
    docs = Path(__file__).resolve().parents[1] / "docs"
    guide = "Asterism_RAG正式题集与预算对照_2026-11-16.md"
    log = "Asterism_Knowledge推进日志_2026-11-17.md"
    frozen = {name: (docs / name).read_bytes() for name in (guide, log)}
    documents = {name: data.decode("utf-8-sig") for name, data in frozen.items()}
    # These filenames deliberately place the table of contents after three relevant same-score fragments.
    names = sorted((f"review-notes-{i}.md" for i in range(4)), key=lambda name: str(document_ids([name])[0]))
    control_title = "Harbor audit gates"
    controls = ["The approval expires after one day.", "The owner keeps the signed packet.", "The fallback reviewer is on call."]
    for name, body in zip(names, [*controls, "A full account is available in the three review notes."], strict=True):
        title = control_title if name == names[-1] else "Reviewed procedure"
        documents[name] = f"# {title}\n{control_title} {body}"
    cases = [
        ("Chroma 迁移复测", guide, "保留相同的 535 个片段"),
        ("正式 Knowledge 向量接口对照", guide, "迁移前的 SQLite 向量基线"),
        ("资料语言与准确术语 A/B", guide, "提前从冻结开发集每个领域选两题"),
        ("正式版本范围接口复测", guide, "两种受控同分顺序均复现"),
        ("63 文档库面板版本筛选", log, "人工搜索的关键词和向量入口共用精确版本范围"),
        ("64 分析版本内的关键词漏召回", log, "原始报告的两条长查询及短词变体"),
    ]
    groups = {"transfer": [
        (name, name, [{"file": file, "contains": fact}], {}) for name, file, fact in cases
    ] + [("three-needed-results", control_title,
          [{"file": name, "contains": fact} for name, fact in zip(names[:3], controls, strict=True)], {})]}
    return ({"documents": documents, "old_versions": {}, "cases": []}, groups,
            {name: sha256(data).hexdigest() for name, data in frozen.items()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_archive_arguments(parser)
    parser.add_argument("--transfer", action="store_true")
    args = parser.parse_args()
    fixture, groups, manifest, fingerprints = load_corpus_and_queries(args)
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "1"}), TemporaryDirectory() as temp:
        root = Path(temp)
        archive_dir, notes_dir = root / "archive", root / "notes"
        archive_dir.mkdir()
        notes_dir.mkdir()
        result = {"archive": run(fixture, groups, archive_dir),
                  "notes": run(*notes(), notes_dir), "manifestSha256": manifest,
                  "fingerprints": fingerprints, "externalCalls": 0}
        if args.transfer:
            transfer_dir = root / "transfer"
            transfer_dir.mkdir()
            transfer_fixture, transfer_groups, source_digests = transfer()
            result["transfer"] = run(transfer_fixture, transfer_groups, transfer_dir)
            result["repoDocumentSha256"] = source_digests
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    for key in ("notes", "transfer") if args.transfer else ("notes",):
        print(json.dumps({key: {mode: {name: group["totals"] for name, group in result[key][mode].items()}
                                for mode in ("0", "1")}}))


if __name__ == "__main__":
    main()
