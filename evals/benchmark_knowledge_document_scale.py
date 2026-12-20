"""Offline document ranking on nested corpora. No production database or model API."""
import argparse
import ast
from collections import Counter
from hashlib import sha256
import json
from math import ceil, log2
from pathlib import Path
import re
from statistics import mean, median
import subprocess
import sys
import sysconfig
from time import perf_counter

from knowledge_document_locations import (REV, SETS, STATE, knowledge_encoder, passage_matrix, shortlist,
                                          source_scopes, split_document, terms)
from score_asterism_rag import norm


SUITE = Path(__file__).parent / "cases/asterism-knowledge-document-scale-v1.json"
KS = (1, 3, 5, 10)
GO_DOC = re.compile(r"(?m)((?:^//[^\n]*\n)+)^func ([A-Z]\w*)(?:\[|\()")


def digest(data):
    return sha256(data).hexdigest()


def standard_library():
    """Extract public API documentation only. No module execution or site-packages."""
    root = Path(subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
    version = (root / "VERSION").read_text().splitlines()[0].removeprefix("go")
    base = root / "src"
    packages = ("archive/tar archive/zip bufio bytes cmp compress/gzip container/heap context crypto/rand "
                "encoding/binary encoding/csv encoding/hex encoding/json encoding/xml errors flag fmt hash/crc32 "
                "html html/template image image/color io io/fs log log/slog maps math math/big math/bits math/rand "
                "mime net net/url os os/exec os/signal path path/filepath reflect regexp runtime slices sort strconv "
                "strings testing text/template time unicode unicode/utf8").split()
    for package in packages:
        for file in sorted((base / package).glob("*.go")):
            if file.name.endswith("_test.go"):
                continue
            body = file.read_text(encoding="utf8")
            for comment, name in GO_DOC.findall(body):
                lines = [line[2:].strip() for line in comment.splitlines() if not line.startswith("//go:")]
                text = "\n".join(lines).strip()
                if text.startswith(name + " "):
                    yield "go", version, f"{package}.{name}", text

    base = Path(sysconfig.get_path("stdlib"))
    version = ".".join(map(str, sys.version_info[:3]))
    packages = ("argparse base64 bisect calendar collections/__init__ configparser contextlib copy csv dataclasses "
                "datetime difflib dis enum filecmp fileinput fnmatch functools glob gzip heapq html/__init__ "
                "html/parser inspect io json/__init__ linecache locale logging/__init__ multiprocessing/__init__ "
                "concurrent/futures/_base contextvars decimal email/utils ipaddress fractions "
                "asyncio/tasks asyncio/streams pathlib/_local pydoc sched tokenize unittest/case "
                "unittest/mock wsgiref/util xml/etree/ElementTree xml/dom/minidom xml/sax/saxutils zipapp "
                "operator os pathlib/__init__ pickle platform pprint random re/__init__ shutil socket sqlite3/dbapi2 "
                "statistics string subprocess tarfile tempfile textwrap threading timeit traceback types typing "
                "unittest/util urllib/parse urllib/request warnings weakref webbrowser zipfile/__init__").split()
    for package in packages:
        path = base / (package + ".py")
        if not path.is_file():
            continue
        module = package.removesuffix("/__init__").replace("/", ".")
        for node in ast.parse(path.read_bytes()).body:
            if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and not node.name.startswith("_"):
                text = ast.get_docstring(node)
                if text:
                    yield "python", version, f"{module}.{node.name}", text


def corpus(config):
    docs, cases = {}, []
    for folder, (expected, _) in SETS.items():
        base = STATE / folder
        raw = (base / "manifest.json").read_bytes()
        assert digest(raw) == expected
        data = json.loads(raw)
        for doc in data["documents"]:
            body = (base / "corpus" / doc["file"]).read_bytes()
            assert digest(body) == doc["sha256"]
            docs[doc["file"]] = body.decode()
        for item in data["cases"]:
            for claim in item["claims"]:
                assert norm(claim["anchor"]) in norm(docs[claim["file"]]), item["id"]
            cases.append({"id": item["id"], "group": "technical" if folder == "rag-formal-v1" else "notes",
                          "question": item["question"], "targets": sorted({c["file"] for c in item["claims"]})})
    docs.update(config["documents"])
    for uid, query, targets in config["cases"]:
        cases.append({"id": uid, "group": "newNotes", "question": query, "targets": targets})
    assert len(docs) == config["sizes"][0] == 50
    assert all(set(c["targets"]) <= docs.keys() for c in cases)
    # Prefer explicitly tested APIs in the first expansion. Other items are sampled by
    # stable name hash, independent of query terms, relevance and model scores.
    needed = {key for _, _, key, _ in config["apiCases"]}
    pools = {"go": {}, "python": {}}
    seen = {" ".join(text.split()) for text in docs.values()}
    for lang, version, name, text in standard_library():
        key = lang + ":" + name
        body_key = " ".join(text.split())
        if key in pools[lang] or body_key in seen or (key not in needed and not 70 <= len(text) <= 1200):
            continue
        seen.add(body_key)
        filename = f"{lang}-{version}-{name.replace('/', '-')}.md"
        pools[lang][key] = (filename, f"# {name}\n\n{text}")
    count = (max(config["sizes"]) - len(docs)) // 2
    selected = []
    for lang, pool in pools.items():
        if len(pool) < count:
            raise ValueError(f"Need {count} distinct {lang} entries, found {len(pool)}")
        keys = sorted(pool, key=lambda k: (k not in needed, digest(k.encode())))
        selected.append([pool[k] for k in keys[:count]])
    for pair in zip(*selected, strict=True):
        docs.update(pair)
    for uid, query, key, anchor in config["apiCases"]:
        file, body = pools[key.split(":")[0]][key]
        assert anchor in " ".join(body.split()) and file in list(docs)[:200], key
        cases.append({"id": uid, "group": "api", "question": query, "targets": [file]})
    assert len(docs) == max(config["sizes"]) and len({c["id"] for c in cases}) == len(cases)
    for case, scope in zip(cases, source_scopes([c["question"] for c in cases]), strict=True):
        case["scope"] = scope
    return docs, cases


def metrics(targets, ranked):
    """Macro recall and complete coverage are distinct when more than one source is required."""
    gold = set(targets)
    if not gold:
        return {}
    assert len(set(ranked)) == len(ranked)
    positions = [i for i, file in enumerate(ranked, 1) if file in gold]
    out = {}
    for k in KS:
        found = sum(p <= k for p in positions)
        out[f"recall{k}"] = found / len(gold)
        out[f"complete{k}"] = int(found == len(gold))
    out["rr10"] = 1 / positions[0] if positions and positions[0] <= 10 else 0
    out["ndcg5"] = (sum(1 / log2(p + 1) for p in positions if p <= 5)
                    / sum(1 / log2(p + 1) for p in range(1, min(5, len(gold)) + 1)))
    return out


def summarize(rows):
    valid = [r for r in rows if r["targets"]]
    aggregate = {k: round(mean(r["metrics"][k] for r in valid), 6) for k in valid[0]["metrics"]} if valid else {}
    return {"questions": len(rows), "answerable": len(valid), "all5": sum(r["metrics"]["complete5"] for r in valid),
            "targetDocs": sum(len(r["targets"]) for r in valid),
            "found5": sum(len(set(r["targets"]) & set(r["ranked"][:5])) for r in valid),
            "negativeNonempty": sum(bool(r["ranked"]) and not r["targets"] for r in rows),
            "scopeViolations": sum(r["scopeViolations"] for r in rows), **aggregate}


def export(run, output):
    """Keep each ranking auditable without committing the corpus or generated embedding matrices."""
    raw = (run / "manifest.json").read_bytes()
    manifest = json.loads(raw)
    cases = {item["id"]: item for item in manifest["cases"]}
    report = {"manifest": manifest, "manifestSha256": digest(raw), "results": {}}
    for size in (11, 35, 50, 200, 500, 985, 1000):
        data = json.loads((run / f"{size}.json").read_bytes())
        assert data.pop("manifestSha256") == digest(raw)
        rows = data.pop("rows")
        for row in rows:
            assert all(row[k] == value for k, value in cases[row["id"]].items())
            assert row["metrics"] == metrics(row["targets"], row["ranked"])
        tech = [r for r in rows if r["group"] == "technical" and r["targets"]]
        data["groups"]["multiTechnical"] = summarize([r for r in tech if len(r["targets"]) > 1])
        data["rankings"] = {r["id"]: r["ranked"] for r in rows}
        report["results"][size] = data
    with output.open("x", encoding="utf8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=1)


def stage(docs, cases, encoder, folder):
    start = perf_counter()
    chunks = []
    for file, body in docs.items():
        for part in split_document(body, file.endswith(".md")):
            chunks.append({"idx": len(chunks), "file": file, "from": part.start_line, "to": part.end_line,
                           "section": part.section, "text": part.text})
    tokens = [terms(c["text"] + " " + (c["section"] or "")) for c in chunks]
    matrix = passage_matrix(encoder, (c["text"] for c in chunks))
    # Measure a standalone float32 matrix, not a production Chroma footprint.
    path = folder / f"{len(docs)}.f32"
    with path.open("xb") as handle:
        matrix.tofile(handle)
    build_ms = (perf_counter() - start) * 1000
    rows, latencies = [], []
    for case in cases:
        if case["group"] == "api" and len(docs) < 200:
            continue
        start = perf_counter()
        result = shortlist(case["question"], case["scope"], encoder, chunks, matrix, tokens, limit=10)
        latencies.append((perf_counter() - start) * 1000)
        prefixes = tuple(s["product"] + "-" + s["release"] + "-" for s in case["scope"])
        violations = sum(not name.startswith(prefixes) for name in result) if prefixes else 0
        rows.append({**case, "ranked": list(result), "scopeViolations": violations,
                     "metrics": metrics(case["targets"], list(result))})
    main = [r for r in rows if r["group"] != "api"]
    groups = {"main": main, "multiple": [r for r in main if len(r["targets"]) > 1],
              "scoped": [r for r in main if r["scope"]], "open": [r for r in main if not r["scope"]]}
    for group in ("technical", "notes", "newNotes", "api"):
        groups[group] = [r for r in rows if r["group"] == group]
    return {"chunks": len(chunks), "sourceBytes": sum(len(s.encode()) for s in docs.values()),
            "matrixBytes": path.stat().st_size, "buildMs": round(build_ms, 2),
            "medianMs": round(median(latencies), 2), "p95Ms": round(sorted(latencies)[ceil(len(latencies)*.95)-1], 2),
            "groups": {key: summarize(items) for key, items in groups.items() if items}, "rows": rows}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("run", type=Path, help="New directory for the frozen manifest and offline measurements")
    parser.add_argument("--freeze", action="store_true")
    parser.add_argument("--measure", action="store_true")
    parser.add_argument("--controls", action="store_true", help="Run only technical questions, omitting the 15 new notes")
    parser.add_argument("--export", type=Path, help="Combine all seven measurements into a new JSON file")
    args = parser.parse_args()
    if args.export and not (args.measure or args.freeze or args.controls):
        export(args.run, args.export)
        return
    if not args.freeze and not args.measure and not args.controls:
        parser.error("Choose --freeze, --measure or --controls")
    config = json.loads(SUITE.read_bytes())
    docs, cases = corpus(config)
    lock = {"suite": config["suite"], "sizes": config["sizes"], "revision": REV,
            "fixtureHash": digest(SUITE.read_bytes()), "cases": cases,
            "sources": [{"file": name, "sha256": digest(text.encode())} for name, text in docs.items()]}
    manifest = args.run / "manifest.json"
    if args.freeze:
        args.run.mkdir()
        manifest.write_text(json.dumps(lock, ensure_ascii=False, indent=1), encoding="utf8")
        print(len(docs), Counter(x["group"] for x in cases), "scoped", [c["id"] for c in cases if c["scope"]])
    if args.measure or args.controls:
        assert json.loads(manifest.read_bytes()) == lock
        encoder = knowledge_encoder(STATE / "em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots" / REV, threads=3)
        controls = {11, 35, len(docs) - len(config["documents"])}
        sizes = (sorted(controls) if args.controls else []) + (config["sizes"] if args.measure else [])
        for size in sizes:
            selected = [c for c in cases if c["group"] == "technical"] if size in controls else cases
            pool = docs if size not in controls else {n: b for n, b in docs.items() if n not in config["documents"]}
            data = stage(dict(list(pool.items())[:size]), selected, encoder, args.run)
            data["manifestSha256"] = digest(manifest.read_bytes())
            with (args.run / f"{size}.json").open("x", encoding="utf8") as out:
                json.dump(data, out, ensure_ascii=False, indent=1)
            print(size, data["groups"]["main"], flush=True)
    if args.export:
        export(args.run, args.export)


if __name__ == "__main__":
    main()
