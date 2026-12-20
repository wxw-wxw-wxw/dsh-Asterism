"""Resolve a technical Go query to a unique current declaration passage."""

from collections import defaultdict
from dataclasses import dataclass
import re
from unicodedata import normalize

from sqlalchemy import and_, select

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.services.knowledge_keyword_search import current_chunks, source_view


GO_SOURCE = re.compile(r"go-([\d.]+)-([a-z-]+)\.md")
GO_TOKEN = re.compile(r"(?<![a-zA-Z0-9_.])[a-zA-Z_][a-zA-Z0-9_.]*")
GO_SYMBOL = re.compile(r"[A-Z][A-Za-z0-9_]*")
GO_DECLARATION = re.compile(
    r"^ {0,3}#{1,6}[ \t]+(?:(?:type|func)\s+|func\s+\(\*?([A-Z]\w*)\)\s+)([A-Z]\w*)\b"
)


@dataclass(frozen=True)
class GoDeclaration:
    package: str
    receiver: str | None
    symbol: str
    passage: dict


def go_tokens(text):
    return {word.rstrip(".") for word in GO_TOKEN.findall(normalize("NFKC", text))}


def package_name(resource):
    return {"database-sql": "sql", "http-request": "http"}.get(resource, resource)


def go_catalog(passages):
    names = defaultdict(list)
    for hit in passages:
        if hit.get("source_product") != "go" or not (label := GO_SOURCE.fullmatch(hit["filename"])):
            continue
        release, resource = label.groups()
        title = hit["text"].partition("\n")[0]
        if release != hit.get("source_release") or not (definition := GO_DECLARATION.match(title)):
            continue
        receiver, symbol = definition.groups()
        package = package_name(resource)
        declaration = GoDeclaration(package, receiver, symbol, hit)
        name = f"{receiver}.{symbol}" if receiver else symbol
        for label in {symbol, name, f"{resource}.{name}", f"{package}.{name}"}:
            names[label].append(declaration)
    return names


def go_definition(query, question, release, names, known_packages=()):
    query_words, question_words = go_tokens(query), go_tokens(question)
    directs = query_words & names.keys()
    if not directs:
        # The tool can omit "Set" from an explicit API name in the user's question.
        directs = {word for word in question_words & names.keys()
                   if word.startswith("Set") and word[3:] in query_words}
    declarations = {entry.passage["citation_id"]: entry for entries in names.values() for entry in entries}
    packages = {entry.package for entry in declarations.values()} | set(known_packages)
    receiver_names = {(entry.package, entry.receiver) for entry in declarations.values() if entry.receiver}
    query_packages = {word.split(".", 1)[0] for word in query_words} & packages
    question_packages = {word.split(".", 1)[0] for word in question_words} & packages
    query_receivers = {(package, receiver) for package, receiver in receiver_names
                       if query_words & {receiver, f"{package}.{receiver}"}}

    def qualified(name, entry):
        if not entry.receiver or "." in name:
            return True
        package, receiver = entry.package, entry.receiver
        if query_packages and package not in query_packages:
            return False
        if query_receivers:
            return (package, receiver) in query_receivers
        if query_packages == {package}:
            return True
        full_name = f"{receiver}.{entry.symbol}"
        return bool(question_words & {receiver, f"{package}.{receiver}", full_name, f"{package}.{full_name}"}) or (
            not query_packages and question_packages == {package})

    hits = {entry.passage["citation_id"]: entry for name in directs for entry in names[name]
            if (not release or entry.passage["source_release"] == release) and qualified(name, entry)}
    # In "sync.Once Do", Once identifies the receiver of the explicitly named method.
    receivers = {(entry.package, entry.receiver) for entry in hits.values() if entry.receiver}
    candidates = [entry.passage for entry in hits.values()
                  if entry.receiver or (entry.package, entry.symbol) not in receivers]
    return candidates[0] if len(candidates) == 1 else None


def query_go_definition(session, query, clues, source):
    """Prefilter physical declaration headings by the exported names in this lookup."""
    if source and source.product != "go":
        return None
    query_words = go_tokens(query)
    query_symbols = {word.rsplit(".", 1)[-1] for word in query_words}
    query_symbols.update(word for word in go_tokens(clues) if word.startswith("Set") and word[3:] in query_words)
    symbols = [re.escape(name) for name in sorted(query_symbols) if GO_SYMBOL.fullmatch(name)]
    if not symbols:
        return None
    declaration = rf"(?:type\s+|func\s+(?:\(\*?\w+\)\s+)?)(?:{'|'.join(symbols)})\b"
    go_versions = KnowledgeVersion.source_product == "go"
    rows = session.execute(current_chunks(select(KnowledgeDocument, KnowledgeVersion, KnowledgeChunk), source).where(
        go_versions, KnowledgeVersion.filename.regexp_match(GO_SOURCE.pattern),
        KnowledgeChunk.section.regexp_match(rf"(?:^| / ){declaration}(?!.* / )"),
    )).all()
    names = go_catalog(source_view(*row) for row in rows)
    if not names:
        return None
    active = select(KnowledgeVersion.filename).join(KnowledgeDocument, and_(
        KnowledgeDocument.id == KnowledgeVersion.document_id,
        KnowledgeDocument.current_version == KnowledgeVersion.version,
    )).where(go_versions)
    known_packages = {package_name(match[2]) for filename in session.scalars(active)
                      if (match := GO_SOURCE.fullmatch(filename))}
    return go_definition(query, clues, source.release if source else None, names, known_packages)
