"""Check whether Chroma can find each new write immediately and after the remaining batches."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from chromadb import __version__

from compare_knowledge_retrieval import app, evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_chroma_reopen import snapshot
from replay_knowledge_personal_notes import load_documents
from app.repositories.knowledge_vector_index import ChromaKnowledgeIndex, vector_id


def batch_visible(collection, ids, vector):
    result = collection.query(query_embeddings=[list(vector)], ids=ids, n_results=len(ids), include=[])["ids"][0]
    assert set(result) <= set(ids)
    return sorted(set(ids) - set(result))


def collect(directory, documents, model, policy, verify_reopen):
    original = ChromaKnowledgeIndex.upsert
    writes = []

    def track(self, space, records):
        original(self, space, records)
        if not records:
            return
        ids = [vector_id(key) for key, _ in records]
        first_vector = space.unit_vector(records[0][1])
        row = {"ids": ids, "query": first_vector}
        if policy != "none":
            coll = self._collection(space)
            start = perf_counter()
            row["missingAfterWrite"] = batch_visible(coll, ids, first_vector)
            row["writeProbeMs"] = (perf_counter() - start) * 1000
            if policy == "repair" and row["missingAfterWrite"]:
                affected = set(row["missingAfterWrite"])
                started = perf_counter()
                original(self, space, [record for record in records if vector_id(record[0]) in affected])
                row["missingAfterRetry"] = batch_visible(coll, ids, first_vector)
                row["oneRetryMs"] = (perf_counter() - started) * 1000
        writes.append(row)

    def after_writes(passages, _search, _verify):
        service = app.state.knowledge_vectors[1]
        collection = service.index._collection(service.space)
        assert collection is not None
        all_ids = sorted(key for row in writes for key in row["ids"])
        assert len(set(all_ids)) == len(all_ids) == len(passages)
        assert set(collection.get(include=[])["ids"]) == set(all_ids)
        full = batch_visible(collection, all_ids, writes[0]["query"])
        after = set()
        for row in writes:
            lost = batch_visible(collection, row["ids"], row["query"])
            row["missingAfterAllBatches"] = lost
            after.update(lost)
            del row["query"]
        initially_missing = {key for row in writes for key in row.get("missingAfterWrite", [])}
        timings = [row["writeProbeMs"] for row in writes if "writeProbeMs" in row]
        result = {"writeChecksEnabled": policy != "none", "policy": policy, "stored": len(all_ids), "missingInFullQuery": full,
                  "missingInBatchQueries": sorted(after), "missingNotDetectedAtWrite": sorted(after - initially_missing)
                  if policy != "none" else None, "medianWriteProbeMs": median(timings) if timings else None,
                  "batches": writes}
        if verify_reopen:
            result.update(collectionName=collection.name, beforeClose=snapshot(collection))
        return result

    with (patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)),
          patch.object(ChromaKnowledgeIndex, "upsert", track)):
        result = evaluate({"documents": documents, "old_versions": {}, "cases": []}, directory, None,
                          production_vector_snapshot=model, keyword_trial=after_writes)
    if verify_reopen:
        helper = Path(__file__).with_name("replay_knowledge_chroma_reopen.py")
        opened = subprocess.run([sys.executable, str(helper), "--reopen", str(directory / "chroma"), result["collectionName"]],
                                check=True, capture_output=True, text=True, encoding="utf-8", timeout=30)
        result["afterReopen"] = json.loads(opened.stdout)
        assert result["afterReopen"]["vectorSha256"] == result["beforeClose"]["vectorSha256"]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--try-repair", action="store_true")
    parser.add_argument("--verify-reopen", action="store_true")
    parser.add_argument("--cycles", type=int, default=2)
    args = parser.parse_args()
    raw = args.fixture.read_bytes()
    documents, digests = load_documents(json.loads(raw))
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    results = []
    with patch.dict(os.environ, flags), TemporaryDirectory() as root:
        policies = ("verify", "repair", "repair", "verify") if args.try_repair else ("none", "verify", "verify", "none")
        for number, policy in enumerate(policies * args.cycles):
            directory = Path(root) / str(number)
            directory.mkdir()
            results.append(collect(directory, documents, args.model, policy, args.verify_reopen))
    report = {"fixtureSha256": sha256(raw).hexdigest(), "repoDocumentSha256": digests, "modelRevision": args.model.name,
              "chromaVersion": __version__, "externalCalls": 0, "builds": results}
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps([{"policy": row["policy"], "finalMissing": len(row["missingInFullQuery"]),
                       "initialMissing": sum(len(batch.get("missingAfterWrite", [])) for batch in row["batches"]),
                       "reopenedMissing": [len(ids) for ids in row.get("afterReopen", {}).get("idsMissingFromFullNeighborQuery", [])],
                       "retries": [{"remaining": len(batch["missingAfterRetry"]), "ms": batch["oneRetryMs"]}
                                   for batch in row["batches"] if "missingAfterRetry" in batch]} for row in results]))


if __name__ == "__main__":
    main()
