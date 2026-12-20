"""See whether closing and reopening a local index restores previously invisible stored IDs."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

from chromadb import PersistentClient, __version__

from audit_knowledge_chroma_recall import vector_fingerprint
from compare_knowledge_retrieval import app, evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_personal_notes import load_documents


def snapshot(collection):
    stored = collection.get(include=["embeddings"])
    records = dict(zip(stored["ids"], stored["embeddings"], strict=True))
    ids = sorted(records)
    assert len(ids) == collection.count()
    counts = []
    for probe in ids[:3]:
        returned = collection.query(query_embeddings=[records[probe].tolist()], ids=ids, n_results=len(ids), include=[])["ids"][0]
        assert set(returned) <= records.keys()
        counts.append(sorted(records.keys() - set(returned)))
    return {"stored": len(ids), "idsMissingFromFullNeighborQuery": counts,
            "vectorSha256": vector_fingerprint(records.items())}


def inspect_active(passages, _search, _verify):
    service = app.state.knowledge_vectors[1]
    collection = service.index._collection(service.space)
    assert collection is not None and collection.count() == len(passages)
    return {"collectionName": collection.name, "beforeClose": snapshot(collection)}


def reopen(path, name):
    client = PersistentClient(path=str(path))
    try:
        print(json.dumps(snapshot(client.get_collection(name, embedding_function=None))))
    finally:
        client.close()


def main():
    if len(sys.argv) == 4 and sys.argv[1] == "--reopen":
        reopen(Path(sys.argv[2]), sys.argv[3])
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--repeats", type=int, default=4)
    args = parser.parse_args()
    raw = args.fixture.read_bytes()
    manifest = json.loads(raw)
    documents, digests = load_documents(manifest)
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    trials = []
    with patch.dict(os.environ, flags), TemporaryDirectory() as root:
        for number in range(args.repeats):
            directory = Path(root) / str(number)
            directory.mkdir()
            with patch("app.api.knowledge.uuid4", side_effect=document_ids(documents)):
                result = evaluate({"documents": documents, "old_versions": {}, "cases": []}, directory, None,
                                  production_vector_snapshot=args.model, keyword_trial=inspect_active)
            reopened = subprocess.run([sys.executable, __file__, "--reopen", str(directory / "chroma"), result["collectionName"]],
                                      check=True, capture_output=True, text=True, encoding="utf-8", timeout=30)
            result["afterReopen"] = json.loads(reopened.stdout)
            assert result["beforeClose"]["vectorSha256"] == result["afterReopen"]["vectorSha256"]
            trials.append(result)
    report = {"chromaVersion": __version__, "modelRevision": args.model.name, "fixtureSha256": sha256(raw).hexdigest(),
              "repoDocumentSha256": digests, "externalCalls": 0, "trials": trials}
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    print(json.dumps([[list(map(len, row[phase]["idsMissingFromFullNeighborQuery"])) for phase in ("beforeClose", "afterReopen")]
                      for row in trials]))


if __name__ == "__main__":
    main()
