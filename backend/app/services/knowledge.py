from collections.abc import Iterator
from dataclasses import dataclass
import re

MAX_KNOWLEDGE_BYTES = 16 * 1024 * 1024
CHUNK_CHARS = 1200
HEADING = re.compile(r"^ {0,3}(#{1,6})[ \t]+(.*)$")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
CJK_LITERAL = re.compile(r"[\u3400-\u9fff\U00020000-\U000323af]{2,}")
HYPHENATED_WORDS = re.compile(r"[a-z]+(?:-[a-z]+)+")
ENGLISH_DURATION_QUESTION = re.compile(r"how long (?:is|are) (?:the |an? )?(.+)")
FALLBACK_WORD = re.compile(r"[a-z][a-z0-9_-]{3,}")
FALLBACK_STOPWORDS = frozenset("about after before could does from have into long must need only require requires should that their this what when where which will with would".split())


def document_query(value: str) -> tuple[str, tuple[str, ...]]:
    """Recognize an explicit English duration question within a normalized query."""
    phrase = " ".join(value.split())
    if phrase.endswith("?"):
        question = ENGLISH_DURATION_QUESTION.fullmatch(phrase[:-1].rstrip())
        if question:
            phrase = question[1]
    phrase = phrase.strip(" ?!。！")
    return phrase, tuple(dict.fromkeys(phrase.split()))


def fallback_term_candidate(term: str) -> bool:
    return bool(CJK_LITERAL.fullmatch(term) or FALLBACK_WORD.fullmatch(term) and term not in FALLBACK_STOPWORDS)


@dataclass(frozen=True)
class DocumentChunk:
    start_line: int
    end_line: int
    section: str | None
    text: str


def split_document(text: str, markdown: bool) -> Iterator[DocumentChunk]:
    """Split within sections and preserve original 1-based line locations."""
    headings: dict[int, str] = {}
    parts: list[str] = []
    start = end = size = 0
    fence: str | None = None

    def take() -> DocumentChunk | None:
        nonlocal size
        content = "\n".join(parts)
        section = " / ".join(headings.values())[:255] or None
        parts.clear()
        size = 0
        return DocumentChunk(start, end, section, content) if content.strip() else None

    for number, line in enumerate(text.split("\n"), 1):
        if markdown:
            marker = FENCE.match(line)
            heading = HEADING.match(line) if fence is None else None
            if marker:
                delimiter, suffix = marker.groups()
                if fence is None:
                    fence = delimiter
                elif delimiter.startswith(fence) and not suffix.strip():
                    fence = None
            if heading:
                previous = take()
                if previous is not None:
                    yield previous
                prefix, title = heading.groups()
                level = len(prefix)
                headings = {depth: value for depth, value in headings.items() if depth < level}
                headings[level] = re.sub(r"[ \t]+#+[ \t]*$", "", title).strip()
        for offset in range(0, max(1, len(line)), CHUNK_CHARS):
            part = line[offset:offset + CHUNK_CHARS]
            if parts and size + len(part) + 1 > CHUNK_CHARS:
                previous = take()
                if previous is not None:
                    yield previous
            if not parts:
                if not part.strip():
                    continue
                start = number
            size += len(part) + bool(parts)
            parts.append(part)
            end = number
    previous = take()
    if previous is not None:
        yield previous
