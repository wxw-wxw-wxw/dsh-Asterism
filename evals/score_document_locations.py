"""Measure navigation and native tool evidence separately, without a model grader."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
import sys

from score_asterism_rag import evidence, supports


def summarize(path):
    raw = path.read_bytes()
    run = json.loads(raw)
    assert run["complete"]
    cases = {item["id"]: item for item in run["cases"]}
    scores = {}
    for item in cases.values():
        docs, claims = item["documents"], item["claims"]
        rows = {}
        for file, positions in docs.items():
            folder = "rag-formal-v1" if item["id"].startswith("f-") else "rag-synthetic-overall-dec11"
            text = (path.parent.parent / folder / "corpus" / file).read_bytes()
            assert (path.parent / item["id"] / file).read_bytes() == text
            lines = text.decode().split("\n")
            rows[file] = [{**p, "file": file, "text": "\n".join(lines[p["from"]-1:p["to"]])} for p in positions]
        windows = [p for group in rows.values() for p in group]
        hits = lambda n: sum(any(supports(c, p) for p in rows.get(c["file"], [])[:n]) for c in claims)
        scores[item["id"]] = dict(facts=len(claims), inDocs=sum(c["file"] in docs for c in claims),
            first=hits(1), both=hits(2), windows=len(windows),
            useful=sum(any(supports(c, p) for c in claims) for p in windows))
    for turn in run["results"]:
        key, arm = turn["id"], turn["arm"]
        assert arm not in scores[key] and not turn.get("pathDenials")
        passages = evidence(turn)
        assert all(p["file"] in cases[key]["documents"] for p in passages)
        usage, tools = Counter(), Counter()
        for step in turn["steps"]:
            assert step.get("usage")
            usage.update(step["usage"])
            tools.update(call["name"] for call in step["calls"])
        first = turn["steps"][0]["usage"]
        scores[key][arm] = dict(end=turn["end"], delivered=sum(
            any(supports(c, p) for p in passages) for c in cases[key]["claims"]),
            firstPrompt=first["inputTokens"]+first["cacheReadTokens"], requests=len(turn["steps"]),
            calls=sum(tools.values()), reads=tools["read"], greps=tools["grep"], elapsedMs=turn["elapsedMs"],
            toolBytes=sum(len(t["text"].encode()) for t in turn["results"]), **usage)
    summary = {}
    for arm in "AB":
        group = [row[arm] for row in scores.values()]
        totals = Counter()
        for row in group:
            totals.update({key: value for key, value in row.items() if key != "end"})
        totals["medianMs"] = median(row["elapsedMs"] for row in group)
        totals["medianTokens"] = median(row["totalTokens"] for row in group)
        totals["completeEvidence"] = sum(0 < x["facts"] == x[arm]["delivered"] for x in scores.values())
        summary[arm] = totals
    totals = {key: sum(row[key] for row in scores.values()) for key in
              ("facts", "inDocs", "first", "both", "windows", "useful")}
    for key in ("inDocs", "first", "both"):
        totals[key+"Complete"] = sum(0 < row["facts"] == row[key] for row in scores.values())
    return {"traceSha256": sha256(raw).hexdigest(), "planSha256": run["plan"], "navigation": totals,
            "totals": summary, "cases": scores}


if __name__ == "__main__":
    result = summarize(Path(sys.argv[1]))
    with Path(sys.argv[2]).open("x", encoding="utf8") as output:
        json.dump(result, output, indent=2)
    print(result["navigation"], result["totals"])
