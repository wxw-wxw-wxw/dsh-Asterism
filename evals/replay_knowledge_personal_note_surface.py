"""Compare lightweight Chinese character matches with the local vector candidates."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from math import log
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from audit_knowledge_single_term import supports
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_personal_notes import load_documents
from app.schemas.retrieval import normalized


HAN = re.compile(r"[\u3400-\u9fff\U00020000-\U000323af]+")
ARMS = ("vector", "character_rank", "rerank_vector", "consensus_top_three", "reciprocal_rank")


def grams(value):
    return {span[offset:offset + size] for span in HAN.findall(normalized(value))
            for size in (2, 3) for offset in range(len(span) - size + 1)}


def case_groups(passages, cases, search, verify):
    by_id = {hit["citation_id"]: hit for hit in passages}
    indexed = {cid: grams(" ".join(filter(None, (hit["filename"], hit["section"], hit["text"])))) for cid, hit in by_id.items()}
    frequencies = Counter(gram for values in indexed.values() for gram in values)
    size = len(by_id)
    weights = {term: (1 + log((size + 1) / (count + 1))) * (1.4 if len(term) == 3 else 1)
               for term, count in frequencies.items()}
    totals = defaultdict(Counter)
    rows = []
    for case in cases:
        for form in ("natural", "focused"):
            query = case[form]
            vector_hits = search(query, True, mode="vector")["matches"]
            vector_ids = [hit["citation_id"] for hit in vector_hits]
            query_grams = grams(query)
            strengths = {cid: sum(weights[term] for term in sorted(query_grams & observed)) for cid, observed in indexed.items()}
            lex_ids = sorted((cid for cid, score in strengths.items() if score > 0), key=lambda cid: (-strengths[cid], cid))[:3]
            pool = Counter()
            for ranking in (vector_ids, lex_ids):
                for rank, citation in enumerate(ranking, 1):
                    pool[citation] += 1 / (60 + rank)
            variants = {"vector": vector_ids, "character_rank": lex_ids,
                        "rerank_vector": sorted(vector_ids, key=lambda cid: -strengths[cid]),
                        "consensus_top_three": [cid for cid in vector_ids if cid in lex_ids],
                        "reciprocal_rank": [cid for cid, _ in pool.most_common(3)]}
            row = {"id": case["id"], "split": case["split"], "form": form, "query": query,
                   "expected": len(case["claims"]), "arms": {}}
            for arm in ARMS:
                identifiers = variants[arm]
                hits = [by_id[cid] for cid in identifiers]
                for hit in hits:
                    verify(hit)
                matches = [[i for i, claim in enumerate(case["claims"]) if supports(claim, hit)] for hit in hits]
                at3 = {item for found in matches for item in found}
                totals[case["split"], form, arm].update(queries=1, expected=len(case["claims"]), at3=len(at3),
                                                        at1=len(matches[0]) if matches else 0,
                                                        negativeQueries=int(not case["claims"] and bool(hits)),
                                                        negativePassages=0 if case["claims"] else len(hits))
                row["arms"][arm] = {"facts": sorted(at3),
                                     "results": [[hit["filename"], hit["start_line"], round(strengths[cid], 3), facts]
                                                 for cid, hit, facts in zip(identifiers, hits, matches, strict=True)]}
            rows.append(row)
    stats = {}
    for (split, form, arm), values in totals.items():
        stats.setdefault(split, {}).setdefault(form, {})[arm] = values
    return {"stats": stats, "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = args.fixture.read_bytes()
    manifest = json.loads(data)
    documents, document_digests = load_documents(manifest)
    fixture = {"documents": documents, "old_versions": {}, "cases": []}
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(fixture["documents"]))):
        report = evaluate(fixture, Path(temp), None, production_vector_snapshot=args.model,
                          keyword_trial=lambda passages, search, verify:
                          case_groups(passages, manifest["cases"], search, verify))
    report.update(suite=manifest["suite"], fixtureSha256=sha256(data).hexdigest(), modelRevision=args.model.name,
                  externalCalls=0)
    if document_digests:
        report["repoDocumentSha256"] = document_digests
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for split, forms in report["stats"].items():
        print(json.dumps({split: {form: {arm: [stats["at1"], stats["at3"], stats["negativeQueries"],
                                               stats["negativePassages"]] for arm, stats in arms.items()}
                                  for form, arms in forms.items()}}))


if __name__ == "__main__":
    main()
