"""Freeze the same document shortlist for both native DSH reading strategies."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from math import log
from pathlib import Path
import re
import subprocess

from compare_knowledge_retrieval import ROOT, knowledge_encoder, passage_matrix, rank_passages
from app.services.knowledge import split_document


STATE = ROOT / "experiments/dsh-local/.state"
REV = "46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59"
SETS = {
    "rag-formal-v1": ("dd65d80e4f30052bae835dff959d751d7892eafa0bff9aba50297fd086231350",
                      "f-p11 f-p12 f-g11 f-i12 f-x08 f-p02 f-x02 f-p13"),
    "rag-synthetic-overall-dec11": ("f85703da00328199e3844c0f87f48c64230310f83637160f6ff8dba202f19733",
                                 "backup-offsite receipts club-photo unknown-club-count"),
}


def terms(text):
    words = re.findall(r"[a-z0-9_]+", text.casefold())
    for part in re.findall(r"[\u3400-\u9fff]+", text):
        words.extend(part[i:i+2] for i in range(len(part)-1))
    return set(words)


def shortlist(question, scopes, encoder, chunks, matrix, tokens, *, limit=5):
    """Fuse lexical and semantic passage ranks. Document rank is its best passage rank."""
    names = {s["product"] + "-" + s["release"] + "-" for s in scopes}
    eligible = [i for i, c in enumerate(chunks) if not names or c["file"].startswith(tuple(names))]
    vocabulary = terms(question)
    df = Counter(word for i in eligible for word in vocabulary & tokens[i])
    score = {i: sum(log((len(eligible)+1)/df[word]) for word in sorted(vocabulary & tokens[i])) for i in eligible}
    lexical = sorted((i for i in eligible if score[i]), key=lambda i: -score[i])
    vector = rank_passages(encoder, [chunks[i] for i in eligible], matrix[eligible], question, len(eligible))
    ranks = Counter()
    for order in (lexical, [hit["idx"] for hit in vector]):
        for rank, i in enumerate(order, 1):
            ranks[i] += 1 / (20 + rank)
    documents = {}
    for i in sorted(eligible, key=lambda i: -ranks[i]):
        hit = chunks[i]
        file = hit["file"]
        if file not in documents and len(documents) >= limit:
            continue
        positions = documents.setdefault(file, [])
        if len(positions) < 2:
            positions.append({"from": hit["from"], "to": hit["to"], "section": hit["section"],
                              "preview": " ".join(hit["text"].split())[:90]})
    return documents


def source_scopes(questions):
    """Use the same edition detection for the native experiment and scale replay."""
    js = """import {knowledgeSourceScopes} from './plugins/memory-tools/src/knowledge-source-scope.ts'
import {readFileSync} from 'node:fs'
console.log(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(knowledgeSourceScopes)))"""
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", js], cwd=STATE.parent,
                                              input=json.dumps(questions).encode()))


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    encoder = knowledge_encoder(STATE / "em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots" / REV, threads=3)
    plans = []
    for suite, (digest, selection) in SETS.items():
        folder = STATE / suite
        raw = (folder / "manifest.json").read_bytes()
        assert sha256(raw).hexdigest() == digest
        manifest = json.loads(raw)
        chunks = []
        for doc in manifest["documents"]:
            name = doc["file"]
            body = (folder / "corpus" / name).read_bytes()
            assert sha256(body).hexdigest() == doc["sha256"]
            for part in split_document(body.decode(), name.endswith(".md")):
                chunks.append({"idx": len(chunks), "file": name, "from": part.start_line, "to": part.end_line,
                               "section": part.section, "text": part.text})
        targets = [next(c for c in manifest["cases"] if c["id"] == key) for key in selection.split()]
        scopes = source_scopes([c["question"] for c in targets])
        tokens = [terms(c["text"] + " " + (c["section"] or "")) for c in chunks]
        matrix = passage_matrix(encoder, (c["text"] for c in chunks))
        for case, limits in zip(targets, scopes, strict=True):
            docs = shortlist(case["question"], limits, encoder, chunks, matrix, tokens)
            plans.append({"suite": suite, "id": case["id"], "documents": docs, "scope": limits})
            print(case["id"], len(docs), flush=True)
    with args.output.open("x", encoding="utf8") as out:
        json.dump(plans, out, indent=2, ensure_ascii=False)


if __name__ == "__main__":
    run()
