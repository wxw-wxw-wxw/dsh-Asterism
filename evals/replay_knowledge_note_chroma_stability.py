"""Replay the same stored vectors from repository notes through multiple Chroma builds."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import chromadb

from audit_knowledge_chroma_recall import audit
from compare_knowledge_retrieval import evaluate
from knowledge_sentence_excerpt_trial import document_ids
from replay_knowledge_personal_notes import load_documents


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--diagnose", action="store_true")
    parser.add_argument("--test-repair", action="store_true")
    args = parser.parse_args()
    raw = args.fixture.read_bytes()
    manifest = json.loads(raw)
    documents, digests = load_documents(manifest)
    questions = manifest["cases"]
    groups = {form: [((case["id"], form), case[form], case["claims"], {}) for case in questions]
              for form in ("natural", "focused")}
    flags = {"HF_HUB_OFFLINE": "1", "ANONYMIZED_TELEMETRY": "FALSE"}
    with (patch.dict(os.environ, flags), TemporaryDirectory() as temp,
          patch("app.api.knowledge.uuid4", side_effect=document_ids(documents))):
        report = evaluate({"documents": documents, "old_versions": {}, "cases": []}, Path(temp), None,
                          production_vector_snapshot=args.model, keyword_trial=lambda passages, search, verify:
                          audit(groups, passages, search, verify, True, diagnose_initial=args.diagnose,
                                test_repair=args.test_repair))
    report.update(suite=manifest["suite"], fixtureSha256=sha256(raw).hexdigest(), modelRevision=args.model.name,
                  repoDocumentSha256=digests, chromaVersion=chromadb.__version__, externalCalls=0)
    with args.output.open("x", encoding="utf-8") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    output = {group: {arm: [value["factsFound"], value["sameTop3"], value["sameOrder"],
                            max((row["ranks"][arm]["maxMissedScoreGap"] for row in details["differences"]), default=0)]
                      for arm, value in details["arms"].items()} for group, details in report["groups"].items()}
    print(json.dumps(output))
    print(json.dumps({"initialCandidateDiagnostics": len(report["initialCandidateDiagnostics"])}))
    if args.test_repair:
        print(json.dumps({"fixedIdRepairTrial": report["fixedIdRepairTrial"]}))


if __name__ == "__main__":
    main()
