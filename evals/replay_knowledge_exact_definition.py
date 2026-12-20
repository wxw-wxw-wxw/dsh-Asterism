"""Compare deterministic definition selection against passages delivered in live Knowledge traces."""

import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from compare_knowledge_retrieval import evaluate
from eval_asterism_rag_fixed import matches
from app.services.knowledge_go_definition import go_catalog, go_definition


SOURCE_LABEL = re.compile(r"(postgresql|go|gin)-([\d.]+)-([a-z-]+)\.md")
SQL_SYNTAX = re.compile(r"语法|文法|(?:能|可以)[^。？?]{0,18}运行|\b(?:syntax|grammar)\b", re.I)
PRIVATE_DEPLOYMENT = re.compile(r"(?:生产|线上|我们服务|实际部署|\bproduction\b|\bdeployment\b).{0,48}"
                                r"(?:实际|生效|当前|配置|数值|多少|\bactual\b|\bconfigured\b)", re.I)
LIMIT = 3


def catalog(passages):
    syntax = defaultdict(list)
    for hit in passages:
        label = SOURCE_LABEL.fullmatch(hit["filename"])
        if not label or (hit.get("source_product"), hit.get("source_release")) != label.groups()[:2]:
            continue
        product, release, resource = label.groups()
        title = hit["text"].splitlines()[0]
        if product == "postgresql" and re.fullmatch(r" {0,3}#{1,6}\s+Synopsis\s*#*\s*", title):
            syntax[release, resource].append(hit)
    return go_catalog(passages), syntax


def command_from_clause(question, query, syntax, releases):
    """Use a quoted SQL clause to confirm a command across the question's selected editions."""
    normalized_query = " ".join(query.upper().split())
    commands = set()
    for quoted in re.findall(r"`([A-Z][A-Z ]{7,})`", question):
        words = quoted.split()
        if len(words) < 3:
            continue
        clue = " ".join(words[:4])
        pattern = re.compile(rf"\b{re.escape(clue)}\b")
        if not pattern.search(normalized_query):
            continue
        commands.update(command for (release, command), hits in syntax.items() if release in releases
                        and any(pattern.search(" ".join(hit["text"].upper().split())) for hit in hits))
    return next(iter(commands)) if len(commands) == 1 else None


def choose_definition(question, args, mode, names, syntax, sql_rule, releases=()):
    if mode != "keyword" or args.get("required_terms") or PRIVATE_DEPLOYMENT.search(question):
        return None
    product, release = args.get("source_product"), args.get("source_release")
    query = args["query"]
    # Only a request already scoped to a PostgreSQL edition can reserve a syntax passage.
    if product == "postgresql":
        command = re.match(r"\s*[`*]?([A-Z][A-Z ]*)", query)
        if not (sql_rule in {"command", "clause"} and release and command and SQL_SYNTAX.search(question)):
            return None
        inferred = command_from_clause(question, query, syntax, releases) if sql_rule == "clause" else None
        for width in (2, 1):
            words = command[1].split()[:width]
            key = "-".join(words).lower()
            if key and (key == inferred or re.search(r"\b" + re.escape(" ".join(words)) + r"\b", question, re.I)):
                hits = syntax.get((release, key), ())
                if hits:
                    return hits[0] if len(hits) == 1 else None
        return None
    if product not in {None, "go"}:
        return None
    return go_definition(query, question, release, names)


def key(hit):
    return hit["filename"], hit["version"], hit["chunk"]


def reserve(hits, definition, seen):
    if not definition or key(definition) in seen or any(key(hit) == key(definition) for hit in hits):
        return hits
    return [*hits[:LIMIT - 1], definition]


def recorded_searches(row, requests):
    delivered = {id for step in row["steps"] for id in step["receivedResults"]}
    outputs = {result["id"]: json.loads(result["text"]) for result in row["results"]
               if result["id"] in delivered and not result["error"]}
    tool_results = [
        (call["args"], outputs[call["id"]]) for step in row["steps"] for call in step["calls"]
        if call["id"] in outputs and outputs[call["id"]]["status"] in {"ok", "empty", "source_version_missing"}
    ]
    assert len(tool_results) == len(requests) <= 2
    remaining = list(requests)
    for args, output in tool_results:
        hits = (output.get("data") or {}).get("matches", [])
        scope = (output.get("data") or {}).get("source_scope") or {}
        identity = args["query"], scope.get("source_product"), scope.get("source_release")
        index = next(i for i, row in enumerate(remaining) if
                     (row["query"], row.get("sourceProduct"), row.get("sourceRelease")) == identity)
        event = remaining.pop(index)
        scoped_args = {**args, "source_product": identity[1], "source_release": identity[2]}
        yield scoped_args, event["mode"], hits, output["status"]


def review(case, hits, alternatives):
    return [i + 1 for i, claim in enumerate(case["claims"])
            if any(matches(location, hit) for hit in hits
                   for location in (claim, *alternatives.get(case["id"], {}).get(i + 1, ())))]


def run_trials(traces, official, alternatives, passages, verify):
    names, syntax = catalog(passages)
    cases = {case["id"]: case for case in official["cases"]}
    rows = []
    policies = {"recorded": None, "go": "off", "go_and_sql": "command", "go_and_scoped_sql_clause": "clause"}
    for label, trace in traces:
        assert trace["complete"]
        for turn in (item for item in trace["results"] if item["knowledge"]):
            case = cases[turn["id"]]
            archived = next(item for item in trace["manifest"]["cases"] if item["id"] == case["id"])
            assert archived == case
            requests = [item for item in trace["searchRequests"] if item["id"] == case["id"]
                        and item["arm"] == turn["arm"] and item["status"] == 200]
            releases = {request["sourceRelease"] for request in requests if request.get("sourceProduct") == "postgresql"}
            selected = {policy: [] for policy in policies}
            slots = []
            for args, mode, hits, status in recorded_searches(turn, requests):
                row = {"query": args["query"], "mode": mode, "sourceProduct": args["source_product"],
                       "sourceRelease": args["source_release"], "baseline": [key(hit) for hit in hits], "added": {}}
                for policy, sql_rule in policies.items():
                    definition = choose_definition(case["question"], args, mode, names, syntax, sql_rule, releases) \
                        if sql_rule is not None and status != "source_version_missing" else None
                    result = reserve(hits, definition, {key(hit) for hit in selected[policy]})
                    if result is not hits:
                        verify(definition)
                        assert not args["source_release"] or (definition["source_product"], definition["source_release"]) == (
                            args["source_product"], args["source_release"])
                        row["added"][policy] = {"source": key(definition), "start": definition["start_line"],
                                                "end": definition["end_line"], "displaced": [key(hit) for hit in hits
                                                                                           if hit not in result]}
                    assert len(result) <= LIMIT
                    selected[policy].extend(result)
                slots.append(row)
            rows.append({"trace": label, "case": case["id"], "arm": turn["arm"], "expected": len(case["claims"]),
                         "slots": slots, "variants": {policy: {
                             "facts": review(case, hits, alternatives), "passages": len(hits),
                             "bytes": sum(len(hit["text"].encode("utf-8")) for hit in hits)
                         } for policy, hits in selected.items()}})
    return rows


def summarize(rows):
    result = {}
    for trace in dict.fromkeys(row["trace"] for row in rows):
        group = [row for row in rows if row["trace"] == trace]
        positives = [row for row in group if row["expected"]]
        negatives = [row for row in group if not row["expected"]]
        result[trace] = {}
        for policy in ("recorded", "go", "go_and_sql", "go_and_scoped_sql_clause"):
            complete = [row for row in positives if len(row["variants"][policy]["facts"]) == row["expected"]]
            result[trace][policy] = {
                "answerableTurns": len(positives), "complete": len(complete),
                "facts": sum(len(row["variants"][policy]["facts"]) for row in positives),
                "lostFacts": sum(len(set(row["variants"]["recorded"]["facts"]) - set(row["variants"][policy]["facts"]))
                                 for row in positives),
                "addedResults": sum(policy in slot["added"] for row in group for slot in row["slots"]),
                "negativePassages": sum(row["variants"][policy]["passages"] for row in negatives),
                "documentBytes": sum(row["variants"][policy]["bytes"] for row in group),
                "newlyComplete": [f'{row["case"]}/{row["arm"]}' for row in complete
                                  if len(row["variants"]["recorded"]["facts"]) != row["expected"]],
            }
    return result


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("snapshot", type=Path)
    cli.add_argument("traces", type=Path, nargs="+")
    cli.add_argument("--equivalents", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    official_bytes = (args.snapshot / "manifest.json").read_bytes()
    official = json.loads(official_bytes)
    fingerprint = sha256(official_bytes).hexdigest()
    documents, labels = {}, {}
    for doc in official["documents"]:
        filename = doc["file"]
        body = (args.snapshot / "corpus" / filename).read_bytes()
        assert sha256(body).hexdigest() == doc["sha256"]
        documents[filename] = body.decode("utf-8")
        product, release, _ = SOURCE_LABEL.fullmatch(filename).groups()
        labels[filename] = {"source_product": product, "source_release": release}
    fixture = {"documents": documents, "source_labels": labels, "old_versions": {}, "cases": []}
    traces, inputs = [], {}
    for path in args.traces:
        raw = path.read_bytes()
        trace = json.loads(raw)
        assert trace["comparison"]["manifestSha256"] == fingerprint
        traces.append((path.stem, trace))
        inputs[str(path)] = sha256(raw).hexdigest()
    alternatives = defaultdict(lambda: defaultdict(list))
    for alt in json.loads(args.equivalents.read_bytes())["reviewedEquivalentEvidence"]:
        alternatives[alt["id"]][alt["claim"]].append({"file": alt["filename"], "line": alt["line"], "anchor": alt["anchor"]})

    def trial(passages, _search, verify):
        rows = run_trials(traces, official, alternatives, passages, verify)
        return {"rows": rows, "summary": summarize(rows)}

    with TemporaryDirectory(prefix="asterism-exact-definition-") as directory:
        report = evaluate(fixture, Path(directory), None, keyword_trial=trial)
    report.update({"traces": inputs, "manifestSha256": fingerprint, "providerCalls": 0,
                   "method": "Hold live queries, modes, scopes, and delivered baseline passages fixed. Reserve at most one existing result slot per request. Compare evidence coverage only.",
                   "exploratoryClausePolicy": "Added after observing the missing SQL command name in the question. A quoted clause can confirm the command using only the archived selected editions, while each returned passage stays in the individual request's edition."})
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps(report["summary"], ensure_ascii=False))


if __name__ == "__main__":
    main()
