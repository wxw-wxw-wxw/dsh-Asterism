"""Replay observed release queries and scoped no-answer controls with a single shorter retry."""

import argparse
import json
import os
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from compare_knowledge_retrieval import evaluate
from replay_knowledge_short_queries import reduce_queries
from replay_knowledge_version_scope import LABELLED_FILE, rated, select_documents


VARIANTS = ("baseline", "strip_han", "technical_short")
CONTROLS = {"f-p10": ("postgresql", "17"), "f-g10": ("go", "1.25"), "f-i10": ("gin", "1.11")}
# The corpus contains general documentation. It cannot establish any of these deployment facts.
DEPLOYMENT_CONTROLS = [
    ("isolation-override", "postgresql", "17", "Read Committed isolation level SELECT actual production private deployment override configured value"),
    ("merge-table-id", "postgresql", "17", "MERGE RETURNING SQL transaction production customer table identifier actual deployed"),
    ("waitgroup-count", "go", "1.25", "WaitGroup goroutine Add Done company production private exact runnable configured count"),
    ("pool-limit", "go", "1.25", "SetMaxOpenConns database sql pool production actual runtime limit number"),
    ("log-retention", "gin", "1.11", "Gin log middleware logger actual retention production private deployed sink exact month"),
    ("proxy-allowlist", "gin", "1.11", "SetTrustedProxies Gin trusted CIDR actual reverse proxy deployment production company ranges"),
]


def measure(report, formal, editions, equivalents, search, verify):
    cases = {case["id"]: case for case in report["manifest"]["cases"]}
    probes = []
    for index, request in enumerate(report["searchRequests"]):
        case = cases[request["id"]]
        product, release = request["sourceProduct"], request["sourceRelease"]
        assert product and release and request["status"] == 200
        allowed = select_documents(editions, product, release)
        claims = [[claim, *equivalents.get(case["id"], {}).get(str(index), [])]
                  for index, claim in enumerate(case["claims"]) if claim["file"] in allowed]
        probes.append((f"{case['id']}/{request['arm']}/{index + 1}", request["query"], product, release, claims))
    for case in formal["cases"]:
        if case["id"] in CONTROLS:
            assert case["split"] == "development" and not case["claims"]
            probes.extend((case["id"], query, *CONTROLS[case["id"]], []) for query in case["queries"])
    probes.extend((name, query, product, release, []) for name, product, release, query in DEPLOYMENT_CONTROLS)

    rows = []
    for name, query, product, release, claims in probes:
        scope = {"source_product": product, "source_release": release}
        allowed = select_documents(editions, product, release)

        def lookup(text):
            response = search(text, True, source=scope)
            assert response["source_scope"] == {**scope, "status": "present" if allowed else "missing"}
            hits = rated(response["matches"], claims, allowed, verify)
            assert all(hit["sourceEditionAllowed"] for hit in hits["hits"])
            return {"query": text, **hits}

        baseline = lookup(query)
        rewrites = reduce_queries(query) if allowed and not baseline["hits"] else (query, query)
        outcomes = {query: baseline}
        for text in rewrites:
            if text not in outcomes:
                outcomes[text] = lookup(text)
        rows.append({"id": name, "scope": scope, "claims": len(claims), "present": bool(allowed),
                     "variants": {variant: outcomes[text] for variant, text in zip(VARIANTS, (query, *rewrites), strict=True)}})

    summary = {variant: {
        "observedQueriesWithEvidence": sum(bool(row["variants"][variant]["claimRanks"]) for row in rows if row["claims"]),
        "newPositiveQueriesWithEvidence": sum(bool(row["variants"][variant]["claimRanks"]) and not row["variants"]["baseline"]["hits"]
                                              for row in rows if row["claims"]),
        "presentNoAnswerQueriesWithCandidates": sum(bool(row["variants"][variant]["hits"])
                                                   for row in rows if row["present"] and not row["claims"]),
        "newNoAnswerQueriesWithCandidates": sum(bool(row["variants"][variant]["hits"]) and not row["variants"]["baseline"]["hits"]
                                               for row in rows if row["present"] and not row["claims"]),
        "missingReleaseQueriesWithCandidates": sum(bool(row["variants"][variant]["hits"]) for row in rows if not row["present"]),
    } for variant in VARIANTS}
    return {"externalCalls": 0, "holdoutQueriesRun": 0, "positiveQueries": sum(bool(row["claims"]) for row in rows),
            "presentNoAnswerQueries": sum(row["present"] and not row["claims"] for row in rows),
            "missingReleaseQueries": sum(not row["present"] for row in rows), "summary": summary, "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("formal", type=Path)
    parser.add_argument("equivalence", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report_bytes = args.report.read_bytes()
    report = json.loads(report_bytes)
    formal = json.loads((args.formal / "manifest.json").read_bytes())
    equivalents = json.loads(args.equivalence.read_bytes())
    assert all(document in formal["documents"] for document in report["manifest"]["documents"])
    documents, editions = {}, {}
    for document in formal["documents"]:
        name = document["file"]
        match = LABELLED_FILE.fullmatch(name)
        body = (args.formal / "corpus" / name).read_bytes()
        assert match and sha256(body).hexdigest() == document["sha256"], name
        documents[name], editions[name] = body.decode(), match.groups()
    labels = {name: {"source_product": tag[0], "source_release": tag[1]} for name, tag in editions.items()}
    fixture = {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}
    with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0"}):
        with TemporaryDirectory(prefix="asterism-scoped-query-") as directory:
            result = evaluate(fixture, Path(directory), None, keyword_trial=lambda _, search, verify:
                              measure(report, formal, editions, equivalents, search, verify))
    result.update({"reportSha256": sha256(report_bytes).hexdigest(), "documents": formal["documents"]})
    with args.output.open("x", encoding="utf-8") as output:
        output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result["summary"], ensure_ascii=False))


if __name__ == "__main__":
    main()
