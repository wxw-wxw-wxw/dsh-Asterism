"""Replay actually dispatched keyword lookups; keep tool slots, version and literal filters fixed."""

import argparse
from collections import Counter
from contextlib import closing, contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from unicodedata import normalize
from unittest.mock import patch
from uuid import UUID

from compare_knowledge_retrieval import ROOT, app, evaluate, get_db
from app.services.knowledge import split_document
from app.services.knowledge_keyword_search import postgres_synopsis
from app.services.knowledge_source_scope import KnowledgeSourceScope
from replay_knowledge_overall_misses import GO_CLUE, frozen_inputs, locator, tool_attempts
from score_asterism_rag import supports


STATE = ROOT / "experiments/dsh-local/.state"
SNAPSHOT = STATE / "rag-formal-v1"
RUNS = {
    "diagnostic": ["gap-resume-dec12"],
    "overall": ["overall-tech-dec11"],
    "repeat": ["native-source-tech-dec11", "native-source-tech-r2-dec11", "tuned-full-dec11",
               "short-method-guard-dec11", "exact-definition-go-transfer-dec11", "exact-definition-dec11-live",
               "definition-hint-dec11-live", "current-holdout-recharge-dec09"],
    "transfer": ["combined-development-v1", "combined-independent-v1", "keyword-ranking-transfer-v1", "query-hint-v1"],
}
PRIVATE = re.compile(r"(?:生产|线上|我们服务|实际部署|\bproduction\b|\bdeployment\b).{0,48}"
                     r"(?:实际|生效|当前|配置|数值|多少|\bactual\b|\bconfigured\b)", re.I)
LITERAL = re.compile(r"\b(?:[A-Za-z]\w*\.){1,2}[A-Z]\w*\b|\b[A-Z][a-z]+\w*[A-Z]\w*\b"
                     r"|\b[A-Z]{4,}\b|\b[A-Za-z]\w*_\w+\b", re.ASCII)
ARMS = ("baseline", "literal", "empty_literal", "empty_multi", "technical_multi", "guarded",
        "scoped", "scoped_one", "scoped_two", "scoped_frequency", "first_only", "second_only", "syntax",
        "reserve_syntax", "filtered_syntax")
PRIVATE_DETAIL = re.compile(r"生产|上线|线上|部署|实测|实配|实际|过去|我们|本服务|本项目|当前服务|本地|"
                            r"\b(?:prod|production|deployment|deployed|our|p\d{2,3}|localhost)\b", re.I)
PRODUCT = re.compile(r"\b(?:go|gin|postgresql)\b", re.ASCII | re.I)


def guarded_hits(response, question, query, required):
    if required or PRIVATE_DETAIL.search(question) or PRIVATE_DETAIL.search(query):
        return []
    if response["retrieval"]["mode"] != "multi_term_coverage":
        return []
    products = {token.lower() for token in PRODUCT.findall(question + " " + query)}
    return [hit for hit in response["matches"] if hit.get("source_product") in products]


def supported(claim, hit):
    if "contains" in claim:
        return claim["file"] == hit["filename"] and claim["contains"] in hit["text"]
    return supports(claim, {"file": hit["filename"], "from": hit["start_line"], "to": hit["end_line"],
                            "text": hit["text"]})


def frequency(hit, query):
    """Favor passages that repeat the same technical identifier in running text."""
    words = set(LITERAL.findall(query))
    text = hit["text"]
    return sum(min(3, len(re.findall(rf"\b{re.escape(word)}\b", text, re.ASCII))) for word in words)


def literal_focus(question, query):
    """Require the literal to be in the question and in the actual query. Do not infer the answer."""
    if PRIVATE.search(question) or len(query.split()) < 2:
        return query
    tokens = {word.casefold() for word in query.split()}
    for token in LITERAL.findall(question):
        if token.casefold() in tokens and token.casefold() not in {"postgresql", "http", "json", "ascii"}:
            return token
    return query


def batches(run, frozen, *, arm=None):
    assert run["manifest"]["documents"] == frozen["documents"]
    cases = {c["id"]: c for c in run["manifest"]["cases"]}
    for row in run["results"]:
        if arm and row["arm"] != arm:
            continue
        if not row.get("knowledge") or row["end"] != "completed" or not row["steps"][0].get("usage"):
            continue
        case = cases[row["id"]]
        # The live natural-query trial deliberately removed the predefined probe strings.
        if arm:
            original, = [item for item in frozen["cases"] if item["id"] == row["id"]]
            assert case == {**original, "queries": []}
        elif not row["id"].startswith("pair-") and case not in frozen["cases"]:
            continue
        attempts = tool_attempts(row)
        calls = []
        for item in run["searchRequests"]:
            if (item["id"], item["arm"]) != (row["id"], row["arm"]) or item["status"] != 200:
                continue
            if item.get("mode") == "vector":
                continue
            args = next(a["args"] for a in attempts if a["args"]["query"] == item["query"]
                        and a["status"] in ("ok", "empty", "source_version_missing")
                        and (not a["args"].get("source_release") or a["args"]["source_release"] == item.get("sourceRelease")))
            calls.append((item["query"], item.get("sourceProduct"), item.get("sourceRelease"),
                          tuple(args.get("required_terms", []))))
        if calls:
            assert len(calls) <= 2
            yield case, calls


def product_plans(groups):
    """Run the actual plugin's selector on input text alone, without any gold fields."""
    inputs = list(dict.fromkeys((case["question"], query, product) for turns in groups.values()
                                for case, calls in turns for query, product, _, _ in calls))
    code = """import { coverageProducts, wantsPostgresSyntax } from './plugins/memory-tools/src/knowledge-coverage.ts'
import { readFileSync } from 'node:fs'
console.log(JSON.stringify(JSON.parse(readFileSync(0, 'utf8')).map(args => [coverageProducts(...args), wantsPostgresSyntax(...args)])))"""
    result = subprocess.run(["node", "--input-type=module", "-e", code], input=json.dumps(inputs), text=True,
                            cwd=STATE.parent, check=True, capture_output=True)
    return dict(zip(inputs, json.loads(result.stdout), strict=True))


def reserve_syntax(query, product, release, required, original, verify):
    """Offline sensitivity check. Reuse the same command matcher on the isolated, immutable fixture."""
    if required:
        return original
    source = KnowledgeSourceScope(product, release)
    # Isolate just the third-place substitution, without trailing commands or required literals.
    with contextmanager(app.dependency_overrides[get_db])() as db:
        heading = postgres_synopsis(db, query, source)
    if not heading or heading in original["matches"]:
        return original
    verify(heading)
    assert (heading["source_product"], heading["source_release"]) == (product, release)
    return {"matches": [*original["matches"][:2], heading], "retrieval": {"mode": "sql_syntax"}}


def run_trials(groups, search, verify, equivalent):
    plans = product_plans(groups)
    cache = {}
    def lookup(question, q, product, release, required, *, combined=False, scoped=False, syntax=None):
        source = {"source_product": product, "source_release": release} if product else {}
        products = tuple(plans[question, q, product][0]) if scoped and not required else ()
        grammar = syntax if (syntax and (not required or syntax == "reserve")
                             and plans[question, q, product][1]) else None
        hints = " ".join(dict.fromkeys(GO_CLUE.findall(normalize("NFKC", question))))
        context = hints if product in (None, "go") and not required and len(hints) <= 512 and not PRIVATE.search(question) else None
        key = q, product, release, required, context, combined, products, grammar
        if key not in cache:
            with patch.dict(os.environ, {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": str(int(combined))}):
                params = {**source, "coverage_product": products} if products else source
                if grammar:
                    params = {**params, "sql_syntax": grammar}
                response = search(q, True, source=params, required_terms=required, go_context=context)
            assert "http_status" not in response and len(response["matches"]) <= 3
            for hit in response["matches"]:
                verify(hit)
                assert all(hit[field] == value for field, value in source.items())
            cache[key] = response
        return cache[key]

    outputs = {}
    for group, turns in groups.items():
        totals = {arm: Counter() for arm in ARMS}
        rows = []
        for case, calls in turns:
            question, claims = case["question"], case["claims"]
            results = []
            for query, product, release, required in calls:
                reduced = query if required else literal_focus(question, query)
                original = lookup(question, query, product, release, required)
                slot = {}
                for arm in ARMS:
                    adjusted = reduced if arm == "literal" or arm == "empty_literal" and not original["matches"] else query
                    multi = arm in ("empty_multi", "technical_multi", "guarded") and not original["matches"]
                    if arm == "technical_multi" and (PRIVATE.search(question) or required):
                        multi = False
                    scoped = (arm.startswith("scoped") or arm == "first_only" and not results
                              or arm == "second_only" and bool(results))
                    variant = {"syntax": "fill", "filtered_syntax": "reserve"}.get(arm)
                    response = lookup(question, adjusted, product, release, required, combined=multi, scoped=scoped,
                                      syntax=variant)
                    if arm == "syntax":
                        assert response["matches"][:len(original["matches"])] == original["matches"]
                    if arm == "filtered_syntax":
                        assert response["matches"][:min(2, len(original["matches"]))] == original["matches"][:2]
                    if arm == "reserve_syntax" and plans[question, query, product][1]:
                        response = reserve_syntax(query, product, release, required, original, verify)
                    if scoped and original["matches"]:
                        assert original == response
                    hits = (guarded_hits(response, question, query, required)
                            if arm == "guarded" and multi else response["matches"])
                    if arm.startswith("scoped") and not original["matches"]:
                        if arm == "scoped_frequency":
                            hits = sorted(hits, key=lambda hit: -frequency(hit, query))[:2]
                        elif arm != "scoped":
                            hits = hits[:1 if arm == "scoped_one" else 2]
                    matched = {i for i, claim in enumerate(claims) if any(
                        supported(source, hit) for source in [claim, *equivalent.get(case["id"], {}).get(str(i), [])]
                        for hit in hits)}
                    previous = {ref for slot in results for ref in slot["arms"][arm]["hits"]}
                    totals[arm].update(lookups=1, changed=int(hits != original["matches"]), passages=len(hits),
                                       displaced=sum(hit not in hits for hit in original["matches"]),
                                       repeats=sum(locator(hit) in previous for hit in hits),
                                       negativeHits=0 if claims else len(hits), slotsWithEvidence=int(bool(matched)),
                                       textBytes=sum(len(hit["text"].encode()) for hit in hits))
                    view = {"query": adjusted, "mode": response["retrieval"]["mode"] if hits else "empty",
                            "found": sorted(matched), "hits": [locator(hit) for hit in hits]}
                    slot[arm] = view
                results.append({"scope": [product, release], "required": required, "arms": slot})
            found = {arm: sorted({i for slot in results for i in slot["arms"][arm]["found"]}) for arm in ARMS}
            for arm, covered in found.items():
                totals[arm].update(turns=1, answerable=int(bool(claims)), available=len(claims), facts=len(covered),
                                   complete=int(bool(claims) and len(claims) == len(covered)),
                                   added=len(set(covered) - set(found["baseline"])),
                                   lost=len(set(found["baseline"]) - set(covered)))
            for slot in results:
                baseline = slot["arms"]["baseline"]
                slot["arms"] = {arm: value for arm, value in slot["arms"].items()
                                if arm == "baseline" or value != baseline}
            rows.append({"id": case["id"], "claims": len(claims), "found": found, "slots": results})
        outputs[group] = {"totals": totals, "rows": rows}
    return {"groups": outputs}


def crossover(path, frozen, fixture, ids, equivalent, *, treatment="scoped"):
    """Replay each arm with both strategies. Preserve observed UUIDs for tied SQLite results."""
    trial = json.loads(path.read_bytes())
    assert trial["complete"] and trial["vectorReady"]["status"] == "ready"
    groups = {arm: list(batches(trial, frozen, arm=arm)) for arm in "AB"}
    assert all(len(turns) == len(trial["manifest"]["cases"]) for turns in groups.values())
    observed = {}
    for row in trial["results"]:
        for record in row["results"]:
            for hit in (json.loads(record["text"]).get("data") or {}).get("matches", []):
                key = UUID(hit["document_id"])
                assert observed.setdefault(hit["filename"], key) == key
    # The runner removes its temporary SQL database. A document that lost every tie
    # may have no citation in the trace. Recover only uniquely identifiable UUIDs
    # from the frozen run's local Chroma index, never the production index.
    index = path.parent / "knowledge.db.chroma" / "chroma.sqlite3"
    with closing(sqlite3.connect(index.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        counts = Counter(UUID(value.split(":")[0]) for value, in db.execute("select embedding_id from embeddings"))
    sizes = {name: len(list(split_document(body, name.endswith(".md")))) for name, body in fixture["documents"].items()}
    assert sorted(counts.values()) == sorted(sizes.values())
    for name, size in sizes.items():
        possible = [uid for uid, n in counts.items() if n == size]
        if name in observed:
            assert observed[name] in possible
        elif len(possible) == 1:
            observed[name] = possible[0]
    unknown = sorted(sizes.keys() - observed.keys())
    assert not unknown or treatment == "syntax" and all(name.startswith("go-") for name in unknown) and all(
        product == "postgresql" for turns in groups.values() for _, calls in turns for _, product, _, _ in calls)
    current = [observed.get(name, default) for name, default in zip(fixture["documents"], ids, strict=True)]
    with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=current):
        data = evaluate(fixture, Path(temp), None,
                        keyword_trial=lambda _, search, verify: run_trials(groups, search, verify, equivalent))
    checked = 0
    for arm, group in data["groups"].items():
        for replay in group["rows"]:
            row, = [r for r in trial["results"] if r["id"] == replay["id"] and r["arm"] == arm]
            returned = [attempt["passages"] for attempt in tool_attempts(row)
                        if attempt["status"] in ("ok", "empty", "source_version_missing")
                        and attempt["args"].get("mode") != "vector"]
            key = "baseline" if arm == "A" else treatment
            actual = [slot["arms"].get(key, slot["arms"]["baseline"])["hits"] for slot in replay["slots"]]
            assert actual == returned, (row["id"], arm, actual, returned)
            checked += len(actual)
    return {"verifiedKeywordLookups": checked, "unresolvedOutOfScope": unknown,
            "documentIds": {name: str(uid) for name, uid in observed.items()}, "groups": data["groups"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--transfer", action="store_true")
    parser.add_argument("--crossover", type=Path, help="Natural-query A/B report with the same frozen documents")
    parser.add_argument("--syntax-crossover", type=Path, help="Natural-query SQL comparison on the same documents")
    args = parser.parse_args()
    frozen = json.loads((SNAPSHOT / "manifest.json").read_bytes())
    scored, _, fixture, ids = frozen_inputs(ROOT / "evals/results/asterism-knowledge-overall-tech-2026-12-11.json",
                                       SNAPSHOT, ROOT)
    groups, hashes, seen = {}, {}, set()
    for group, names in RUNS.items():
        if group == "transfer" and not args.transfer:
            continue
        groups[group] = []
        for name in names:
            raw = (STATE / f"knowledge-plugin-ab-{name}/report.json").read_bytes()
            hashes[name] = sha256(raw).hexdigest()
            for case, calls in batches(json.loads(raw), frozen):
                key = (case["id"], tuple(calls))
                if key not in seen:
                    groups[group].append((case, calls))
                    seen.add(key)
    raw = (ROOT / "evals/cases/asterism-knowledge-adaptive-contrast-v1.json").read_bytes()
    contrast = json.loads(raw)
    assert contrast["manifestSha256"] == sha256((SNAPSHOT / "manifest.json").read_bytes()).hexdigest()
    hashes["contrast"] = sha256(raw).hexdigest()
    groups["contrast"] = [({**case, "question": case["query"]}, [(case["query"], case["scope"]["source_product"],
                            case["scope"]["source_release"], ())]) for case in contrast["cases"]]
    raw = (ROOT / "evals/cases/asterism-knowledge-syntax-probes-v1.json").read_bytes()
    hashes["syntaxProbes"] = sha256(raw).hexdigest()
    probes = json.loads(raw)
    groups["syntaxProbes"] = [(case, [(case["query"], "postgresql", case["release"], ())]) for case in probes]
    env = {"MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH": "0", "MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER": "0"}
    with patch.dict(os.environ, env):
        with TemporaryDirectory() as temp, patch("app.api.knowledge.uuid4", side_effect=ids):
            report = evaluate(fixture, Path(temp), None,
                              keyword_trial=lambda _, search, verify: run_trials(groups, search, verify, scored["equivalentEvidence"]))
        if args.crossover:
            raw = args.crossover.read_bytes()
            hashes["crossover"] = sha256(raw).hexdigest()
            report["crossover"] = crossover(args.crossover, frozen, fixture, ids, scored["equivalentEvidence"])
        if args.syntax_crossover:
            raw = args.syntax_crossover.read_bytes()
            hashes["syntaxCrossover"] = sha256(raw).hexdigest()
            extra = [{"id": p["id"], "split": "probe", "claims": p["claims"], "question":
                      p["question"].replace("PostgreSQL " + p["release"], "PostgreSQL " + p["release"] + " 文档")}
                     for p in probes[:5]]
            reference = {**frozen, "cases": [*frozen["cases"], *extra]}
            report["syntaxCrossover"] = crossover(args.syntax_crossover, reference, fixture, ids, scored["equivalentEvidence"],
                                                   treatment="syntax")
    report.update(externalCalls=0, fingerprints=hashes)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(report, out, ensure_ascii=False, indent=1)
    for group, data in report["groups"].items():
        print(group, {arm: [values[key] for key in ("facts", "available", "complete", "negativeHits", "lost", "textBytes")]
                      for arm, values in data["totals"].items()})


if __name__ == "__main__":
    main()
