"""Replay rejected second-stage requests against the same document IDs, offline."""
from hashlib import sha256
import json
from pathlib import Path
import sys

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from score_asterism_rag import supports

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from app.models.knowledge import KnowledgeVersion
from app.services.knowledge_documents import passages


def replay():
    base = ROOT / "experiments/dsh-local/.state/large-ab-dec13-literals"
    raw = (base / "report.json").read_bytes()
    assert sha256(raw).hexdigest() == "d30aa730a2418df513386c6886bd16d3af2a17dd3e3e82f6b4a03025f5f4058e"
    trace = json.loads(raw)
    sources = {v["file"]: v["sha256"] for v in json.loads((base / "plan.json").read_bytes())["sources"]}
    claims = {v["id"]: v["claims"] for v in trace["cases"]}
    engine = create_engine("sqlite:///file:" + (base / "knowledge.db").as_posix() + "?mode=ro&uri=true")
    output = []
    with Session(engine) as session:
        for row in trace["results"]:
            if row["arm"] != "B":
                continue
            replies = {hit["id"]: json.loads(hit["text"]) for hit in row["results"] if not hit["error"]}
            if not any(r.get("status") == "invalid_arguments" for r in replies.values()):
                continue
            docs = {}
            for step in row["steps"]:
                for call in step["calls"]:
                    args, reply = call["args"], replies[call["id"]]
                    if args.get("action", "search") == "search":
                        # These exact traces have no user-required literal or edition restriction.
                        assert not args.get("required_terms") and not reply["data"].get("source_scope")
                        docs.update({d["document"]: d for d in reply["data"]["documents"]})
                    elif reply["status"] == "invalid_arguments":
                        doc = docs[args["document"]]
                        rev = session.scalars(select(KnowledgeVersion).where(
                            KnowledgeVersion.filename == doc["filename"],
                            KnowledgeVersion.version == doc["version"])).one()
                        assert rev.sha256 == sources[rev.filename]
                        action, query = args["action"], args["query"]
                        assert action == "locate" or (action == "grep" and args["required_terms"] == [query])
                        result = passages(session, rev.document_id, rev.version, None, None, 1,
                                          query if action == "grep" else None, None,
                                          query if action == "locate" else None)
                        hits = result["matches"]
                        assert hits and all(h["filename"] == doc["filename"] and h["is_current"] for h in hits)
                        windows = [{"file": h["filename"], "from": h["start_line"], "to": h["end_line"],
                                    "text": h["text"]} for h in hits]
                        output.append({"id": row["id"], "args": args, "file": doc["filename"],
                                       "chunks": [h["chunk"] for h in hits],
                                       "supportedLines": [c["line"] for c in claims[row["id"]]
                                                          if any(supports(c, w) for w in windows)]})
    assert len(output) == 5
    return output


if __name__ == "__main__":
    results = replay()
    print([(row["id"], row["chunks"], row["supportedLines"]) for row in results])
    with Path(sys.argv[1]).open("x", encoding="utf8") as out:
        json.dump(results, out, ensure_ascii=False, indent=2)
