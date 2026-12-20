from contextlib import closing
import sqlite3
import unittest

from replay_knowledge_fts import build_index, fts_ranking, guarded_trigram, match_expression
from replay_knowledge_keyword_rank import adjacent_fragments, api_heading_candidate, with_anchor


def passage(identifier, text, chunk=1, *, section="Types / type DB ¶", version=1, page=None):
    return {"document_id": identifier, "version": version, "chunk": chunk, "section": section, "page": page,
            "filename": "go-1.25-database-sql.md", "source_product": "go", "source_release": "1.25",
            "citation_id": f"{identifier}/v{version}/c{chunk}", "text": text}


class KeywordRankReplayTest(unittest.TestCase):
    def test_api_heading_uses_first_chunk_and_refuses_ambiguity(self):
        first = passage("guide", "DB is safe for concurrent use")
        later = passage("guide", "Additional information", 2)
        assert api_heading_candidate("database/sql *sql.DB concurrency", [later, first]) == first
        assert api_heading_candidate("database/sql *sql.DB concurrency", [first, passage("copy", "Other")]) is None
        assert api_heading_candidate("sql.DB context.Cause", [first]) is None
        assert api_heading_candidate("http.DB", [first]) is None
        assert with_anchor([first], first) == [first]

    def test_adjacent_probe_stays_in_edition_section_and_page(self):
        first = passage("guide", "First", 2)
        before = passage("guide", "Before", 1, section="Different heading")
        after = passage("guide", "After", 3)
        other_revision = passage("guide", "Old", 1, version=2)
        by_key = {(hit["document_id"], hit["version"], hit["chunk"]): hit for hit in (first, before, after, other_revision)}
        assert adjacent_fragments([first], by_key) == [after]

    def test_fts_filter_and_literal_quoting(self):
        old = passage("old", "database queue shares data") | {"source_release": "1.24"}
        current = passage("new", "queue uses private connections")
        with closing(sqlite3.connect(":memory:")) as database:
            for tokenizer in ("unicode61", "trigram"):
                build_index(database, [old, current], tokenizer)
                assert fts_ranking(database, [old, current], tokenizer, "queue", {"source_product": "go", "source_release": "1.25"}) == [current]
                assert fts_ranking(database, [old, current], tokenizer, "queue", {"source_product": "go", "source_release": "9"}) == []
        assert match_expression('foo "bar"', "trigram") == '"foo" OR """bar"""'

    def test_reserved_candidate_preserves_the_two_highest_and_exact_results(self):
        base = [passage(str(i), "body") for i in range(3)]
        spelling = [passage("new", "found via FTS")]
        assert guarded_trigram(base, spelling, "multi_term_coverage") == (base, [*base[:2], spelling[0]])
        assert guarded_trigram(base, spelling, "exact") == (base, base)
        assert guarded_trigram(base, base[1:], "multi_term_coverage") == (base, base)
        assert guarded_trigram([], spelling, "empty") == (spelling, spelling)
