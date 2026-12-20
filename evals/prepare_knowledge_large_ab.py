"""Recreate the frozen 1,000-document workspace. Only public docs and synthetic notes."""
from pathlib import Path
import json
import sys

from benchmark_knowledge_document_scale import corpus, digest, STATE, SUITE, SETS


def prepare(folder):
    raw = (Path(__file__).parent / "results/asterism-knowledge-document-scale-2026-12-13.json").read_bytes()
    assert digest(raw) == "9196b00f69f0ceafdab5c91be8efc9b3ebfce20ea374dd55098eb0b45991e44e"
    manifest = json.loads(raw)["manifest"]
    docs, _ = corpus(json.loads(SUITE.read_bytes()))
    assert manifest["sources"] == [{"file": name, "sha256": digest(body.encode())} for name, body in docs.items()]
    cases = []
    for suite, (expected, selection) in SETS.items():
        data = (STATE / suite / "manifest.json").read_bytes()
        assert digest(data) == expected
        items = {item["id"]: item for item in json.loads(data)["cases"]}
        for uid in selection.split():
            cases.append({k: items[uid][k] for k in ("id", "question", "claims")})
    workspace = folder / "corpus"
    workspace.mkdir(parents=True, exist_ok=False)
    for name, body in docs.items():
        assert Path(name).name == name and name.endswith((".md", ".txt"))
        (workspace / name).write_bytes(body.encode())
    plan = {"sources": manifest["sources"], "cases": cases}
    payload = json.dumps(plan, ensure_ascii=False).encode()
    (folder / "plan.json").write_bytes(payload)
    print(len(docs), len(cases), digest(payload))


if __name__ == "__main__":
    prepare(STATE / ("large-ab-" + sys.argv[1]))
