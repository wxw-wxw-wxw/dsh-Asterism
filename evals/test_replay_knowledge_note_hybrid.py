from replay_knowledge_note_hybrid import weak_semantic_slot


def hits(*identities):
    return [{"citation_id": id} for id in identities]


def test_exact_keyword_results_are_preserved_even_when_semantic_hits_are_different():
    lexical, semantic = hits("a", "b"), hits("c", "d")
    assert weak_semantic_slot(lexical, semantic, "exact", spare_only=False) is lexical
    assert weak_semantic_slot(lexical, semantic, "exact", spare_only=True) is lexical


def test_weak_keyword_results_add_only_one_distinct_semantic_candidate():
    lexical, semantic = hits("a", "b"), hits("a", "c", "d")
    assert weak_semantic_slot(lexical, semantic, "single_term", spare_only=True) == hits("a", "b", "c")
    assert weak_semantic_slot(lexical, hits("a", "b"), "single_term", spare_only=False) is lexical


def test_full_weak_results_can_only_replace_last_slot_and_empty_uses_existing_fallback():
    lexical, semantic = hits("a", "b", "c"), hits("d", "e", "f")
    assert weak_semantic_slot(lexical, semantic, "single_term", spare_only=True) is lexical
    assert weak_semantic_slot(lexical, semantic, "single_term", spare_only=False) == hits("a", "b", "d")
    assert weak_semantic_slot([], semantic, "empty", spare_only=True) == semantic
