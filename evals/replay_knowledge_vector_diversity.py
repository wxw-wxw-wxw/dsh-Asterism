"""Test whether document and section diversity improves the same three vector slots."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import app, evaluate, passage_matrix, rank_passages
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_personal_notes import load_documents


LIMIT = 3
POOL = 12
ARMS = ("vector", "per_document", "per_section", "reserve_section", "mmr")


def section(hit):
    return hit["document_id"], hit["section"], hit["page"]


def different(candidates, key):
    chosen, keys = [], set()
    for hit in candidates:
        group = key(hit)
        if group in keys:
            continue
        keys.add(group)
        chosen.append(hit)
        if len(chosen) == LIMIT:
            break
    return chosen


def marginal_relevance(candidates, vectors):
    selected, remaining = candidates[:1], candidates[1:]
    while len(selected) < LIMIT and remaining:
        def score(hit):
            vector = vectors[hit["citation_id"]]
            redundancy = max(float(vector @ vectors[other["citation_id"]]) for other in selected)
            return 0.8 * hit["cosine"] - 0.2 * redundancy

        choice = max(remaining, key=score)
        selected.append(choice)
        remaining = [hit for hit in remaining if hit["citation_id"] != choice["citation_id"]]
    return selected


def replay(passages, cases, search, verify):
    encoder = app.state.knowledge_vectors[1].encoder
    matrix = passage_matrix(encoder, [hit["text"] for hit in passages])
    vectors = {hit["citation_id"]: vec for hit, vec in zip(passages, matrix, strict=True)}
    totals, rows_audit = defaultdict(Counter), Counter()
    rows = []
    for case in cases:
        assert all(any(supports(claim, hit) for hit in passages) for claim in case["claims"]), case["id"]
        for form in ("natural", "focused"):
            query = case[form]
            hits = search(query, True, mode="vector")["matches"]
            exact = rank_passages(encoder, passages, matrix, query, limit=len(passages))
            ids = [hit["citation_id"] for hit in hits]
            exact_by_id = {hit["citation_id"]: hit for hit in exact}
            rows_audit.update(requests=1, exactOrder=int(ids == [hit["citation_id"] for hit in exact[:LIMIT]]))
            baseline = [exact_by_id[cid] for cid in ids]
            pool = [*baseline, *(hit for hit in exact if hit["citation_id"] not in ids)][:POOL]
            distinct = baseline
            if len(baseline) == LIMIT and len({section(hit) for hit in baseline}) == 1:
                extra = next((hit for hit in pool[LIMIT:] if section(hit) != section(baseline[0]) and
                              hit["cosine"] >= baseline[-1]["cosine"] - 0.045), None)
                if extra:
                    distinct = [*baseline[:LIMIT - 1], extra]
            options = {"vector": baseline, "per_document": different(pool, lambda hit: hit["document_id"]),
                       "per_section": different(pool, section), "reserve_section": distinct,
                       "mmr": marginal_relevance(pool, vectors)}
            row = {"id": case["id"], "split": case["split"], "form": form, "query": query,
                   "expected": len(case["claims"]), "arms": {}}
            for arm in ARMS:
                selected = options[arm]
                for hit in selected:
                    verify(hit)
                supported = [[i for i, claim in enumerate(case["claims"]) if supports(claim, hit)] for hit in selected]
                found = {i for group in supported for i in group}
                totals[case["split"], form, arm].update(queries=1, expected=len(case["claims"]), at3=len(found),
                                                        first=len(supported[0]) if supported else 0,
                                                        complete=int(bool(case["claims"]) and len(found) == len(case["claims"])),
                                                        negativePassages=0 if case["claims"] else len(selected),
                                                        distinctDocuments=len({hit["document_id"] for hit in selected}),
                                                        changed=int([hit["citation_id"] for hit in selected] != ids))
                row["arms"][arm] = {"facts": sorted(found),
                                     "results": [[hit["filename"], hit["section"], hit["start_line"], hit["cosine"], facts]
                                                 for hit, facts in zip(selected, supported, strict=True)]}
            rows.append(row)
    summary = {}
    for (split, form, arm), values in totals.items():
        summary.setdefault(split, {}).setdefault(form, {})[arm] = values
    return {"summary": summary, "rows": rows, "chromaAndExact": rows_audit}


def controls():
    filler = "裁片登记表用于记录样本放置、标签核对和装箱。每轮确认交接去向，结束前复查裁片和标签，再完成装箱记录。"
    paragraphs = (
        "裁片登记表先核对双层标签，归还前不要撕掉测试标记。",
        "裁片登记表要求把长边放在右手，两件样本之间留四指宽。",
        "裁片登记表在装箱前抄下纸卷批次，负责人复核尾码。",
    )
    same_section = "# 裁片登记\n## 裁片登记表\n" + "\n".join(fact + filler * 14 for fact in paragraphs)
    documents = {
        "裁片排程.md": same_section,
        "临时裁片检查.md": "# 周末临展手续\n请在彩印票通过闸门后，依照展场通知查上墙顺序。",
        "出库手帐.md": "# 临时出库\n衣物借给剧组表演。样本归还后需先在手帐签领。",
        "纸卷交接.txt": "择日将上周买的纸卷顺路带回。有任何费用，先在发票上写验收人。",
        "版材收纳.md": "# 版材收纳\n## 临时启用\n卷成环的版材先套上纸筒，两侧用细带固定。"
                         "\n## 下次重新取用\n正式排版前把版材在夹架静置三小时。",
        "版材练习.md": "# 版材新手试作\n版材收纳是课堂后半段，同组同学另带纸筒。",
    }
    cases = [
        {"id": "three-facts-same-section", "split": "controls", "natural": "裁片登记表在标签、放置和装箱方面怎么要求？",
         "focused": "裁片登记表 标签 放置 装箱",
         "claims": [{"file": "裁片排程.md", "contains": fact} for fact in paragraphs]},
        {"id": "different-sections-same-file", "split": "controls", "natural": "卷起来暂存的版材再拿来用，要怎么收好，以及排前放多久？",
         "focused": "版材收纳 临时启用 正式排版", "claims": [
             {"file": "版材收纳.md", "contains": "两侧用细带固定"}, {"file": "版材收纳.md", "contains": "静置三小时"}]},
        {"id": "unrecorded-measurement", "split": "controls", "natural": "这批裁片的存档时间精确到几点几分？",
         "focused": "裁片登记表 实际 存档时间", "claims": []},
    ]
    return documents, cases


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--controls", action="store_true")
    args = parser.parse_args()
    raw = args.fixture.read_bytes()
    manifest = json.loads(raw)
    documents, digests = load_documents(manifest)
    fixtures = {"notes": (documents, manifest["cases"])}
    if args.controls:
        fixtures["controls"] = controls()
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    report = {}
    with patch.dict(os.environ, flags), TemporaryDirectory() as temp:
        for name, (documents, cases) in fixtures.items():
            directory = Path(temp) / name
            directory.mkdir()
            with patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)):
                report[name] = evaluate({"documents": documents, "old_versions": {}, "cases": []}, directory, None,
                                        production_vector_snapshot=args.model, keyword_trial=lambda passages, search, verify:
                                        replay(passages, cases, search, verify))
    report.update(suite=manifest["suite"], fixtureSha256=sha256(raw).hexdigest(), modelRevision=args.model.name,
                  repoDocumentSha256=digests, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for name in fixtures:
        print(json.dumps({name: {split: {form: {arm: [stats["at3"], stats["complete"], stats["negativePassages"],
                                                     stats["changed"]] for arm, stats in variants.items()}
                                          for form, variants in group.items()}
                                 for split, group in report[name]["summary"].items()}}))


if __name__ == "__main__":
    main()
