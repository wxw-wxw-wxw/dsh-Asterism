"""Freeze the public documentation used by both Asterism evaluation arms."""

import argparse
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


CASE_FILE = Path(__file__).parent / "cases" / "asterism-rag-calibration.json"
VOID = set("area base br col embed hr img input link meta param source track wbr".split())
BLOCK = set("article aside blockquote div dd dl dt li ol p section table tr ul".split())


class Documentation(HTMLParser):
    def __init__(self, *, go: bool):
        super().__init__()
        self.go = go
        self.stack: list[str] = []
        self.inside = 0
        self.skip = 0
        self.pre = False
        self.parts: list[str] = []
        self.found = False

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag not in VOID:
            self.stack.append(tag)
        if not self.inside and not self.found:
            selected = "Documentation-content" in attrs.get("class", "").split() if self.go else attrs.get("id") == "docContent"
            if selected:
                self.inside, self.found = len(self.stack), True
        if not self.inside or self.skip:
            return
        if tag in {"script", "style", "nav", "svg", "button"}:
            self.skip = len(self.stack)
        elif re.fullmatch(r"h[1-6]", tag):
            self.parts.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "pre":
            self.parts.append("\n\n```text\n")
            self.pre = True
        elif tag == "li":
            self.parts.append("\n- ")
        elif tag in {"td", "th"}:
            self.parts.append(" | ")
        elif tag == "br":
            self.parts.append("\n")

    def handle_startendtag(self, tag, attributes):
        self.handle_starttag(tag, attributes)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag not in self.stack:
            return
        depth = len(self.stack) - self.stack[::-1].index(tag)
        if self.inside and not self.skip:
            if tag == "pre":
                self.pre = False
                self.parts.append("\n```\n\n")
            elif tag in BLOCK or re.fullmatch(r"h[1-6]", tag):
                self.parts.append("\n\n" if tag != "tr" else "\n")
        if self.skip and depth <= self.skip:
            self.skip = 0
        if self.inside and depth <= self.inside:
            self.inside = 0
        del self.stack[depth - 1:]

    def handle_data(self, data):
        if self.inside and not self.skip:
            self.parts.append(data if self.pre else re.sub(r"\s+", " ", data))


def preserve_body(filename: str, url: str, response: bytes) -> str:
    raw = response.decode("utf-8-sig").replace("\r\n", "\n")
    if urlsplit(url).hostname == "raw.githubusercontent.com":
        body = raw
    else:
        parser = Documentation(go=filename.startswith("go-"))
        parser.feed(raw)
        if not parser.found:
            raise ValueError(f"missing documentation body in {filename}")
        body = re.sub(r"\n{3,}", "\n\n", "".join(parser.parts))
        if filename == "go-1.25-http-request.md":
            # Keep the Request type and its methods, with adjacent methods as retrieval distractors.
            sections = list(re.finditer(r"(?m)^#+[ \t]+type[ \t]+(\w+)(?:[ \t]+¶[^\n]*)?[ \t]*$", body))
            start = next((n for n, item in enumerate(sections) if item[1] == "Request"), None)
            if start is None or start + 1 == len(sections):
                raise ValueError("missing net/http Request section")
            body = body[sections[start].start():sections[start + 1].start()]
    body = body.strip()
    if len(body) < 300:
        raise ValueError(f"unexpectedly short document {filename}")
    return f"# {filename.removesuffix('.md')}\n\nSource: {url}\n\n{body}\n"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("destination", type=Path)
    cli.add_argument("--cases", type=Path, default=CASE_FILE)
    cli.add_argument("--reuse", type=Path, action="append", default=[])
    args = cli.parse_args()
    plan = json.loads(args.cases.read_text(encoding="utf-8"))
    if len({case["id"] for case in plan["cases"]}) != len(plan["cases"]):
        raise ValueError("duplicate case ID")
    reusable = {}
    for snapshot in args.reuse:
        previous = json.loads((snapshot / "manifest.json").read_text(encoding="utf-8"))
        for entry in previous["documents"]:
            name, url = entry["file"], entry["url"]
            payload = (snapshot / "corpus" / name).read_bytes()
            if hashlib.sha256(payload).hexdigest() != entry["sha256"]:
                raise ValueError(f"source snapshot failed byte verification: {name}")
            reusable[name, url] = payload.decode(), entry
    bodies = {}
    documents = []
    for name, url in plan["documents"].items():
        if (name, url) in reusable:
            text, entry = reusable[name, url]
            bodies[name] = text
            documents.append(entry)
            continue
        with urlopen(Request(url, headers={"User-Agent": "Asterism public-document evaluation"}), timeout=25) as response:
            raw = response.read(3 * 1024 * 1024 + 1)
        if len(raw) > 3 * 1024 * 1024:
            raise ValueError(f"source exceeded the calibration limit: {name}")
        text = preserve_body(name, url, raw)
        bodies[name] = text
        documents.append({"file": name, "url": url, "sha256": hashlib.sha256(text.encode()).hexdigest(),
                          "original_sha256": hashlib.sha256(raw).hexdigest(), "lines": len(text.splitlines())})

    errors = []
    for case in plan["cases"]:
        for claim in case["claims"]:
            needle = " ".join(claim["anchor"].split()).casefold()
            lines = bodies[claim["file"]].splitlines()
            offset = 0
            if section := claim.get("section"):
                headings = [i for i, line in enumerate(lines) if re.match(r"^#+\s", line)]
                sections = [i for i in headings if " ".join(lines[i].split()).lstrip("# ").startswith(section.lstrip("# "))]
                if len(sections) != 1:
                    errors.append(f"{case['id']} expected one section, found {len(sections)}: {section}")
                    continue
                offset = sections[0]
                end = next((i for i in headings if i > offset), len(lines))
                lines = lines[offset:end]
            locators = [offset + i + 1 for i, line in enumerate(lines) if needle in " ".join(line.split()).casefold()]
            if len(locators) != 1:
                errors.append(f"{case['id']} expected one anchor, found {len(locators)}: {claim['anchor']}")
            else:
                claim["line"] = locators[0]
    if errors:
        raise ValueError("\n".join(errors))

    args.destination.mkdir(parents=True)
    corpus = args.destination / "corpus"
    corpus.mkdir()
    for name, body in bodies.items():
        (corpus / name).write_bytes(body.encode())
    manifest = {**plan, "documents": documents}
    (args.destination / "manifest.json").write_text(json.dumps(manifest,
                                                             ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Frozen {len(documents)} documents, {len(plan['cases'])} questions")


if __name__ == "__main__":
    main()
