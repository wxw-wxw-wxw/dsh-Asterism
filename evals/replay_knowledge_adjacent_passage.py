"""Replay a bounded next-passage probe without changing Knowledge retrieval."""

import re

from replay_knowledge_exact_definition import LIMIT


CLAUSE = re.compile(r"(?<![\w.])[A-Z][A-Z0-9_]*(?:[ \t]+[A-Z][A-Z0-9_]*)+(?![\w.])")
QUALIFIED_API = re.compile(r"(?<![\w.])(?:[A-Za-z][A-Za-z0-9_]*\.){1,2}[A-Z][A-Za-z0-9_]*(?![\w.])")


def passage_key(hit):
    return hit["document_id"], hit["version"], hit["chunk"]


def terms_near_boundary(query):
    clues = set(QUALIFIED_API.findall(query))
    for phrase in CLAUSE.findall(query):
        words = phrase.split()
        for width in range(2, min(len(words), 4) + 1):
            clues.update(" ".join(words[index:index + width]) for index in range(len(words) - width + 1))
    return [re.compile(rf"(?<![\w.]){re.escape(clue)}(?![\w.])") for clue in sorted(clues)]


def adjacent_passage(query, hits, available):
    """Find a next passage only when an explicit technical clue repeats across the boundary."""
    clues = terms_near_boundary(query)
    if not clues:
        return None
    present = {passage_key(hit) for hit in hits}
    for anchor in hits[:LIMIT - 1]:
        identity = passage_key(anchor)
        next_key = (*identity[:2], identity[2] + 1)
        next_passage = available.get(next_key)
        if (next_passage is None or next_key in present or not anchor["section"]
                or anchor["section"] != next_passage["section"] or anchor["page"] != next_passage["page"]
                or not 0 <= next_passage["start_line"] - anchor["end_line"] <= 2):
            continue
        tail = " ".join([line.strip() for line in anchor["text"].splitlines() if line.strip()][-2:])
        head = " ".join([line.strip() for line in next_passage["text"].splitlines() if line.strip()][:2])
        if any(clue.search(tail) and clue.search(head) for clue in clues):
            return next_passage
    return None


def with_adjacent_passage(hits, continuation, *, spare_only):
    if continuation is None or (spare_only and len(hits) == LIMIT):
        return hits
    return [*hits[:LIMIT - 1], continuation]
