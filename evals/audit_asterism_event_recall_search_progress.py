"""Replay archived recall steps and measure whether the tools exposed anything new."""

import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path


USAGE_KEYS = ("inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "totalTokens")
NOVELTY = ("events", "turns", "excerpts", "sourceChars", "summaryChars", "readBoundaries")


def key(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def search_clues(event, matches):
    for hit in matches:
        turn = (event, hit["session_id"], hit["end_seq"])
        yield "turns", turn
        excerpt = hit.get("excerpt", "").strip()
        if excerpt:
            yield "excerpts", (*turn, excerpt)


def observations(name, payload):
    data = payload.get("data") or {}
    if name == "memory_search":
        for hit in data.get("events", []):
            yield "events", hit["event_id"]
            yield from search_clues(hit["event_id"], hit.get("matches", []))
        return
    event = data.get("event_id")
    if event is None:
        return
    if data.get("matches"):
        yield from search_clues(event, data["matches"])
    format_ = data.get("format")
    sources = data["records"] if format_ == "visible_sources" else [data]
    for source in sources:
        if source.get("format") == "visible_source":
            category = "sourceChars"
            position = (event, source["session_id"], source["event_seq"])
        elif source.get("format") == "summary_json":
            category = "summaryChars"
            position = (event,)
        else:
            continue
        start = source["text_offset"]
        for offset in range(start, start + len(source["text"])):
            yield category, (*position, offset)
    if data.get("next") or data.get("at_end_of_range"):
        yield "readBoundaries", (event, key(data.get("next")), key(data.get("read_scope")), data.get("reason_code"))


def read_calls(row):
    calls, results = {}, {}
    for event in row["events"]:
        if event["type"] == "tool/call":
            tool = event["data"]
            calls[tool["callId"]] = tool
        elif event["type"] == "tool/result":
            message = event["data"]["message"]
            assert not message["isError"] and len(message["content"]) == 1
            results[message["toolCallId"]] = json.loads(message["content"][0]["text"])
    assert calls.keys() == results.keys(), "Each archived call must have exactly one result."
    by_step = defaultdict(list)
    for call_id, call in calls.items():
        assert call["name"] in ("memory_search", "memory_read")
        by_step[call["step"]].append((call, results[call_id]))
    return by_step


def replay_row(row):
    by_step = read_calls(row)
    requests = {q["caseRequest"]: q for q in row["requests"]}
    assert set(by_step) == {number for number, q in requests.items() if q["finish"] == "tool-calls"}
    assert row["grade"]["normalEnd"] and not row["grade"]["leaked"]
    assert requests[len(requests)]["finish"] == "stop"
    assert all(q["usage"] and "originalEvidence" in q for q in requests.values())
    known = {name: set() for name in NOVELTY}
    previous_queries = set()
    steps = []
    for number, calls in sorted(by_step.items()):
        discovered = {name: set() for name in NOVELTY}
        query_keys = set()
        search_results = []
        read_statuses = []
        for call, result in calls:
            if call["name"] == "memory_search":
                args = {"limit": 3, "offset": 0, "channel": "all", "mode": "literal", **json.loads(call["arguments"])}
                identity = key(args)
                query_keys.add(identity)
                search_results.append({"query": args["query"], "status": result["status"],
                                       "exactRepeatFromEarlierStep": identity in previous_queries})
            else:
                read_statuses.append(result["status"])
            for category, observation in observations(call["name"], result):
                discovered[category].add(observation)
        # Parallel calls see the same earlier history. A sibling result cannot make another call redundant.
        fresh = {name: len(discovered[name] - known[name]) for name in NOVELTY}
        for name in NOVELTY:
            known[name].update(discovered[name])
        previous_queries.update(query_keys)
        steps.append({"step": number, "searches": search_results, "readStatuses": read_statuses,
                      "new": fresh, "searchOnlyWithoutNewMaterial": bool(search_results) and not read_statuses and not any(fresh.values()),
                      "usage": requests[number]["usage"]})
    required = len(row["case"]["expected"])
    checkpoints = {}
    for streak in (1, 2):
        count = 0
        for step in steps:
            count = count + 1 if step["searchOnlyWithoutNewMaterial"] else 0
            if count == streak:
                number = step["step"]
                checkpoints[str(streak)] = {"step": number,
                    "allExpectedOriginalsAlreadyInInput": len(requests[number]["originalEvidence"]) == required if required else None,
                    "laterToolProducingRequests": sum(item["step"] > number for item in steps)}
                break
    return {"case": row["case"]["id"], "group": row["case"]["group"], "arm": row["arm"],
            "requiredOriginals": required, "originalsInFinalRequest": len(requests[len(requests)]["originalEvidence"]),
            "steps": steps, "hypotheticalCheckpoints": checkpoints,
            "totalUsage": {name: sum(q["usage"][name] for q in requests.values()) for name in USAGE_KEYS}}


def summarize(rows):
    search_steps = [step for row in rows for step in row["steps"] if step["searches"]]
    stalled = [step for step in search_steps if step["searchOnlyWithoutNewMaterial"]]
    checkpoints = {}
    for streak in ("1", "2"):
        observed = [row["hypotheticalCheckpoints"][streak] for row in rows if streak in row["hypotheticalCheckpoints"]]
        checkpoints[streak] = {"casesReached": len(observed),
                               "answerableCasesWithoutAllOriginalsAtCheckpoint": sum(q["allExpectedOriginalsAlreadyInInput"] is False for q in observed),
                               "laterActualToolProducingRequests": sum(q["laterToolProducingRequests"] for q in observed)}
    return {"cases": len(rows), "searchProducingRequests": len(search_steps),
            "searchCalls": sum(len(step["searches"]) for step in search_steps),
            "exactSearchRepeats": sum(hit["exactRepeatFromEarlierStep"] for step in search_steps for hit in step["searches"]),
            "searchOnlyRequestsWithoutNewMaterial": len(stalled),
            "usageOnSearchOnlyRequestsWithoutNewMaterial": {name: sum(step["usage"][name] for step in stalled) for name in USAGE_KEYS},
            "allUsage": {name: sum(row["totalUsage"][name] for row in rows) for name in USAGE_KEYS}, "checkpoints": checkpoints}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("traces", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    files, rows = [], []
    for path in args.traces:
        content = path.read_bytes()
        trace = json.loads(content)
        assert trace["state"] == "complete" and trace["recallSemanticSlots"] and trace["limit"] is None
        files.append({"path": path.as_posix(), "sha256": sha256(content).hexdigest()})
        rows.extend({"trace": path.name, **replay_row(row)} for row in trace["rows"])
    grouped = {arm: {outcome: summarize([row for row in rows if row["arm"] == arm and bool(row["requiredOriginals"]) == answerable])
                     for outcome, answerable in (("answerable", True), ("noAnswer", False))}
               for arm in ("semantic-two", "semantic-three")}
    result = {"traces": files, "externalModelRequests": 0, "groups": grouped, "rows": rows,
              "definitions": ["New material means a new event, matching turn, excerpt, original Unicode character offset, summary offset, or read boundary compared with earlier steps.",
                              "Retrieval novelty is observable and does not certify the content supports an answer.",
                              "Usage is for requests that produced the identified calls and includes all preceding input and cache reads; it is not a causal cost or a savings estimate.",
                              "Hypothetical checkpoints use the recorded trajectory only. They do not predict answers or usage after an early final response."]}
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps(grouped, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
