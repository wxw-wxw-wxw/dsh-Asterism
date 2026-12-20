"""Score delivered evidence, paired user-visible outcomes and provider usage separately."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
import sys

from score_asterism_rag import evidence, supports, reply_outcome


def summarize(path, grades):
    raw = path.read_bytes()
    run = json.loads(raw)
    assert run["complete"] and run["documents"] == 1000
    plan = (path.parent / "plan.json").read_bytes()
    assert sha256(plan).hexdigest() == run["plan"] and json.loads(plan)["cases"] == run["cases"]
    sources = {row["file"]: row["sha256"] for row in json.loads(plan)["sources"]}
    for name, digest in sources.items():
        assert sha256((path.parent / "corpus" / name).read_bytes()).hexdigest() == digest
    report = dict(plan=run["plan"], trace=sha256(raw).hexdigest(), documents=len(sources),
                  index=run["vectorReady"], resumed=run.get("resumed", []), cases={}, totals={})
    for item in run["cases"]:
        key, claims = item["id"], item["claims"]
        entry = dict(question=item["question"], facts=len(claims))
        report["cases"][key] = entry
        for arm in "AB":
            row, = [v for v in run["results"] if v["id"] == key and v["arm"] == arm]
            assert row["knowledge"] == (arm == "B")
            observed = evidence(row)
            assert all(p["file"] in sources for p in observed)
            usage, calls, vectors = Counter(), Counter(), Counter()
            for step in row["steps"]:
                if step["usage"]:
                    usage.update(step["usage"])
                for call in step["calls"]:
                    calls[call["args"].get("action", "search") if arm == "B" else call["name"]] += 1
            received = {rid for step in row["steps"] for rid in step["receivedResults"]}
            batches = []
            if arm == "B":
                for result in row["results"]:
                    if result["id"] in received and not result.get("error"):
                        data = json.loads(result["text"]).get("data") or {}
                        if "documents" in data:
                            batches.append([d["filename"] for d in data["documents"]])
                            vectors[data["vector_status"]] += 1
            ok, refs = grades[key][arm]
            assert type(ok) is bool and all(0 <= ref < len(claims) for ref in refs)
            assert not ok or reply_outcome(row) == "answered"
            hits = [i for i, claim in enumerate(claims) if any(supports(claim, p) for p in observed)]
            grounded = ok and len(set(hits) & set(refs)) == len(claims)
            entry[arm] = dict(reply=reply_outcome(row), correct=ok, grounded=grounded, delivered=hits,
                              cited=refs, requests=len(row["steps"]), missingUsage=sum(not s["usage"] for s in row["steps"]),
                              elapsedMs=row["elapsedMs"], tools=dict(calls), toolCalls=sum(calls.values()),
                              errors=sum(bool(r.get("error")) for r in row["results"]), pathDenials=row.get("pathDenials", 0),
                              toolBytes=sum(len(r["text"].encode()) for r in row["results"]), **usage)
            if arm == "B":
                gold = {c["file"] for c in claims}
                entry[arm].update(vectorStatus=dict(vectors), candidates=batches,
                                  firstAll=bool(gold) and bool(batches) and gold.issubset(batches[0]),
                                  eventualAll=bool(gold) and gold.issubset({f for batch in batches for f in batch}))
    complete = [e for e in report["cases"].values() if all(
        not e[a]["missingUsage"] and e[a]["reply"] == "answered" for a in "AB")]
    report["completePairs"] = len(complete)
    for arm in "AB":
        group = [(e["facts"], e[arm]) for e in report["cases"].values()]
        totals = {k: sum(row[k] for _, row in group) for k in
                  ("requests", "missingUsage", "toolCalls", "errors", "pathDenials", "toolBytes", "inputTokens",
                   "cacheReadTokens", "outputTokens", "totalTokens", "correct", "grounded")}
        totals.update(facts=sum(n for n, _ in group), delivered=sum(len(v["delivered"]) for _, v in group),
                      completePairTokens=sum(e[arm]["totalTokens"] for e in complete),
                      completePairInput=sum(e[arm]["inputTokens"] for e in complete),
                      completePairOutput=sum(e[arm]["outputTokens"] for e in complete),
                      completePairCache=sum(e[arm]["cacheReadTokens"] for e in complete),
                      completePairMedianMs=median(e[arm]["elapsedMs"] for e in complete) if complete else None,
                      answerable=sum(n > 0 for n, _ in group),
                      completeEvidence=sum(0 < n == len(v["delivered"]) for n, v in group),
                      answerableCorrect=sum(n > 0 and v["correct"] for n, v in group),
                      abstained=sum(not n and v["correct"] for n, v in group),
                      medianTokens=median(v["totalTokens"] for _, v in group),
                      medianMs=median(v["elapsedMs"] for _, v in group))
        if arm == "B":
            for k in ("firstAll", "eventualAll"):
                totals[k] = sum(row[k] for _, row in group)
        report["totals"][arm] = totals
    return report


if __name__ == "__main__":
    result = summarize(Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_bytes()))
    with Path(sys.argv[3]).open("x", encoding="utf8") as output:
        json.dump(result, output, indent=2, ensure_ascii=False)
    print(result["totals"])
