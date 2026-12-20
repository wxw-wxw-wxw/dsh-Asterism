"""Freeze a synthetic personal-notes fixture for the live Knowledge A/B runner."""

import argparse
import hashlib
import json
from pathlib import Path

from score_asterism_rag import norm


def prepare(repository: Path, destination: Path) -> None:
    fixture = repository / "evals/cases/asterism-knowledge-personal-notes-v1.json"
    spec = json.loads(fixture.read_text(encoding="utf-8"))
    if set(spec) != {"suite", "documents", "cases"}:
        raise ValueError("The live notes corpus must contain only inline synthetic material")
    documents = {file: content.encode("utf-8") for file, content in spec["documents"].items()}
    lines = {file: content.decode("utf-8").splitlines() for file, content in documents.items()}
    cases = []
    for item in spec["cases"]:
        if item["split"] != "holdout" and item["id"] not in {"backup-offsite", "receipts"}:
            continue
        claims = []
        for claim in item["claims"]:
            file, anchor = claim["file"], claim["contains"]
            matches = [i for i, line in enumerate(lines[file], 1) if norm(anchor) in norm(line)]
            if len(matches) != 1:
                raise ValueError(f"{item['id']}: expected a unique anchor, found lines {matches}")
            claims.append({"file": file, "line": matches[0], "anchor": anchor})
        cases.append({"id": item["id"], "split": "synthetic", "question": item["natural"],
                      "queries": [item["focused"]], "claims": claims})
    manifest = {"suite": spec["suite"], "counts": {"synthetic": len(cases)}, "cases": cases,
                "documents": [{"file": file, "sha256": hashlib.sha256(content).hexdigest()}
                              for file, content in documents.items()]}
    corpus = destination / "corpus"
    corpus.mkdir(parents=True)
    for file, content in documents.items():
        (corpus / file).write_bytes(content)
    (destination / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    prepare(Path(__file__).resolve().parents[1], parser.parse_args().destination)
