from replay_knowledge_adjacent_passage import adjacent_passage, passage_key, with_adjacent_passage


def hit(number, first, last, body, **scope):
    defaults = {"document_id": "locking", "version": 1, "section": "Row-Level Locks", "page": None}
    return {**defaults, **scope, "chunk": number, "start_line": first, "end_line": last, "text": body}


ANCHOR = hit(10, 153, 166, "Row-Level Lock Modes\n\nFOR UPDATE\n")
NEXT = hit(11, 167, 182, "FOR UPDATE keeps the rows locked until the transaction ends.\n")


def choose(query, current, candidates):
    return adjacent_passage(query, current, {passage_key(hit): hit for hit in candidates})


def test_next_passage_requires_a_technical_clue_repeated_near_the_boundary():
    assert choose("FOR UPDATE lock released", [ANCHOR], [NEXT]) is NEXT
    assert choose("row locks release lock", [ANCHOR], [NEXT]) is None
    assert choose("FOR UPDATE", [ANCHOR], [{**NEXT, "text": "FOR SHARE holds these locks."}]) is None
    assert choose("FOR UPDATE", [{**ANCHOR, "text": "FOR UPDATE\ntext\nother text"}], [NEXT]) is None


def test_next_passage_must_keep_document_version_section_page_and_line_continuity():
    for field, value in (("document_id", "other"), ("version", 2), ("section", "Other"), ("page", 2), ("start_line", 170)):
        assert choose("FOR UPDATE", [ANCHOR], [{**NEXT, field: value}]) is None
    assert choose("FOR UPDATE", [ANCHOR, NEXT], [NEXT]) is None


def test_full_result_only_replaces_the_third_candidate_and_keeps_its_anchor():
    unrelated = hit(4, 28, 45, "No matching clue.")
    other = hit(6, 52, 67, "Other locks.")
    full = [unrelated, ANCHOR, other]
    assert choose("FOR UPDATE", full, [NEXT]) is NEXT
    assert with_adjacent_passage(full, NEXT, spare_only=True) is full
    assert with_adjacent_passage(full, NEXT, spare_only=False) == [unrelated, ANCHOR, NEXT]
    assert choose("FOR UPDATE", [unrelated, other, ANCHOR], [NEXT]) is None
