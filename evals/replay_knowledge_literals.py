"""Replay previous searches with fixed queries. Measure accessible evidence, not generated answers."""
from hashlib import sha256
import json
from pathlib import Path
import sys
from uuid import UUID

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from score_asterism_rag import supports

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / "experiments/dsh-local/.state"
sys.path.insert(0, str(ROOT / "backend"))
from app.models.knowledge import KnowledgeVectorScanSchedule
from app.repositories.vector_index import ChromaEventIndex
from app.services.knowledge_documents import passages, rank_documents
from app.services.knowledge_vector_search import local_knowledge_vector_index


def check(session, vectors, query, required, targets):
    results = rank_documents(session, None, query, None, required, vectors)
    assert results["vector_status"] in ("ready", "empty")
    facts, best = set(), set()
    docs = results["documents"]
    for doc in docs:
        if not any(c["file"] == doc["filename"] for c in targets):
            continue
        start = 1
        while start:
            page = passages(session, doc["document_id"], doc["version"], None, required, start, None, None)
            for hit in page["matches"]:
                evidence = dict(file=hit["filename"], text=hit["text"], **{"from": hit["start_line"], "to": hit["end_line"]})
                for i, claim in enumerate(targets):
                    if supports(claim, evidence):
                        facts.add(i)
                        if hit["chunk"] in doc["best"]:
                            best.add(i)
            start = page["next_chunk"]
    session.rollback()
    return {"documents": [d["filename"] for d in docs], "readable": sorted(facts), "locate": sorted(best)}


def replay():
    base = STATE / "large-ab-dec13"
    raw = (base / "report.json").read_bytes()
    assert sha256(raw).hexdigest() == "1805788e0e8399d96c3b21c799ee49a247788555a75e3bb7bac9c00aec1ea597"
    trace = json.loads(raw)
    claims = {item["id"]: item["claims"] for item in trace["cases"]}
    revision = "46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59"
    model = STATE / "em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots" / revision
    engine = create_engine("sqlite:///" + (base / "knowledge.db").as_posix())
    store = ChromaEventIndex(base / "chroma")
    rows = []
    try:
        with Session(engine) as session:
            session.connection().exec_driver_sql("PRAGMA query_only = ON")
            scope = UUID(session.get(KnowledgeVectorScanSchedule, 1).scope_id)
            vectors = local_knowledge_vector_index(("BAAI/bge-small-zh-v1.5", revision, model), store, scope)
            assert vectors.status(session)["indexed_chunks"] == 1543
            for row in trace["results"]:
                if row["arm"] != "B":
                    continue
                for step in row["steps"]:
                    for call in step["calls"]:
                        args = call["args"]
                        if not args.get("required_terms"):
                            continue
                        assert set(args) == {"query", "required_terms"}
                        hit = dict(id=row["id"], **args)
                        for mode, required in [("previous", args["required_terms"]), ("withoutModelFilter", [])]:
                            hit[mode] = check(session, vectors, args["query"], required, claims[row["id"]])
                        rows.append(hit)
    finally:
        store.close()
        engine.dispose()
    assert len(rows) == 5
    return rows


if __name__ == "__main__":
    results = replay()
    for item in results:
        print(item["id"], *(item[k]["readable"] for k in ("previous", "withoutModelFilter")),
              "locate", item["withoutModelFilter"]["locate"])
    with Path(sys.argv[1]).open("x", encoding="utf8") as output:
        json.dump(results, output, ensure_ascii=False, indent=2)
