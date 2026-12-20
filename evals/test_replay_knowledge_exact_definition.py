from replay_knowledge_exact_definition import catalog, choose_definition, key, reserve


def hit(filename, product, release, markdown, id, chunk=1):
    return {"filename": filename, "source_product": product, "source_release": release, "version": 1,
            "text": markdown, "citation_id": id, "chunk": chunk}


GO = hit("go-1.25-database-sql.md", "go", "1.25", "## func (*DB) SetMaxIdleConns\nDefinition", "go-current")
CONTEXT = hit("go-1.25-context.md", "go", "1.25", "## type Context\nDefinition", "context")
DONE = hit("go-1.25-sync.md", "go", "1.25", "## func (*WaitGroup) Done\nDefinition", "done")
ONCE = hit("go-1.25-sync.md", "go", "1.25", "## type Once\nDefinition", "once", chunk=3)
ONCE_DO = hit("go-1.25-sync.md", "go", "1.25", "## func (*Once) Do\nDefinition", "once-do", chunk=4)
MERGE_16 = hit("postgresql-16-merge.md", "postgresql", "16", "## Synopsis\nWHEN NOT MATCHED THEN insert", "pg-16")
MERGE_17 = hit("postgresql-17-merge.md", "postgresql", "17",
               "## Synopsis\nWHEN NOT MATCHED BY SOURCE THEN { update | delete }", "pg-17")
CLAUSE_QUESTION = "同一份 SQL 使用 `WHEN NOT MATCHED BY SOURCE THEN DELETE`，两版都能直接运行吗？"


def select(question, query, passages, *, product=None, release=None, rule="off", releases=(), more=None, mode="keyword"):
    names, syntax = catalog(passages)
    args = {"query": query, "source_product": product, "source_release": release, **(more or {})}
    return choose_definition(question, args, mode, names, syntax, rule, releases)


def test_short_query_can_use_exact_api_name_explicit_in_question():
    assert select("database/sql 的 SetMaxIdleConns 默认值是多少？", "MaxIdleConns", [GO]) is GO
    assert select("SetMaxIdleConns 的默认值是多少？", "MaxIdleConns", [GO]) is None
    assert select("默认空闲连接是多少？", "MaxIdleConns", [GO]) is None
    assert select("SetMaxIdleConns 的默认值是多少？", "sql.DB.SetMaxIdleConns", [GO]) is GO


def test_go_ambiguity_fails_closed_but_explicit_edition_narrows_search():
    other = hit("go-1.24-database-sql.md", "go", "1.24", GO["text"], "go-old")
    passes = [GO, other]
    assert select("sql.DB.SetMaxIdleConns", "SetMaxIdleConns", passes) is None
    assert select("sql.DB.SetMaxIdleConns", "SetMaxIdleConns", passes, product="go", release="1.25") is GO
    duplicate = {**GO, "citation_id": "duplicate"}
    assert select("sql.DB.SetMaxIdleConns", "SetMaxIdleConns", [GO, duplicate], product="go", release="1.25") is None


def test_bare_method_needs_owner_and_respects_conflicting_query_package():
    passages = [CONTEXT, DONE]
    assert select("调用 CancelFunc 后什么时候结束？", "context Done channel", passages) is None
    assert select("WaitGroup.Done 和 context 的区别？", "context Done channel", passages) is None
    assert select("Done 怎样用？", "Done", passages, product="go", release="1.25") is None
    assert select("Done 怎样用？", "sync Done", passages) is DONE
    assert select("WaitGroup.Done 怎样用？", "Done", passages) is DONE


def test_explicit_receiver_and_short_method_select_the_method_over_a_type():
    another_do = {**ONCE_DO, "text": "## func (*Other) Do\nDefinition", "citation_id": "other-do"}
    passages = [ONCE, ONCE_DO, another_do]
    assert select("sync.Once.Do panic 后会重试吗？", "sync.Once Do panic", passages) is ONCE_DO
    assert select("sync.Once.Do panic 后会重试吗？", "Once Do locked", passages) is ONCE_DO
    assert select("Do 怎样用？", "sync Do", passages) is None
    assert select("sync.Once.Do panic 后会重试吗？", "sync.Once", passages) is ONCE


def test_definition_requires_actual_heading_and_keeps_special_query_routes():
    index = {**GO, "text": "## Index\nfunc (*DB) SetMaxIdleConns", "citation_id": "index"}
    assert select("SetMaxIdleConns", "SetMaxIdleConns", [index]) is None
    assert select("线上 SetMaxIdleConns 实际配置多少？", "sql.DB.SetMaxIdleConns", [GO]) is None
    assert select("SetMaxIdleConns", "sql.DB.SetMaxIdleConns", [GO], more={"required_terms": ["local"]}) is None
    assert select("SetMaxIdleConns", "sql.DB.SetMaxIdleConns", [GO], mode="vector") is None


def test_sql_clause_can_identify_command_without_importing_another_editions_evidence():
    query = "MERGE syntax WHEN NOT MATCHED BY SOURCE"
    passages = [MERGE_16, MERGE_17]
    for release, expected in (("16", MERGE_16), ("17", MERGE_17)):
        assert select(CLAUSE_QUESTION, query, passages, product="postgresql", release=release,
                      rule="clause", releases={"16", "17"}) is expected
    assert select(CLAUSE_QUESTION, query, passages, product="postgresql", release="16",
                  rule="clause", releases={"16"}) is None
    assert select(CLAUSE_QUESTION, query, passages, product="postgresql", release="16", rule="command") is None
    assert select("MERGE 的语法是什么？", "MERGE syntax", passages, product="postgresql",
                  release="16", rule="command") is MERGE_16


def test_sql_clause_does_not_confirm_an_unrelated_command_or_duplicate_syntax():
    unrelated = hit("postgresql-16-select.md", "postgresql", "16", "## Synopsis\nSELECT column", "select")
    args = {"product": "postgresql", "release": "16", "rule": "clause", "releases": {"16", "17"}}
    assert select(CLAUSE_QUESTION, "SELECT WHEN NOT MATCHED BY SOURCE", [MERGE_16, MERGE_17, unrelated], **args) is None
    duplicate = {**MERGE_16, "citation_id": "duplicate"}
    assert select(CLAUSE_QUESTION, "MERGE WHEN NOT MATCHED BY SOURCE", [MERGE_16, MERGE_17, duplicate], **args) is None


def test_spare_slot_preserves_first_two_candidates_and_does_not_repeat_delivered_definition():
    originals = [dict(GO, chunk=index, citation_id=f"original-{index}") for index in range(2, 5)]
    assert reserve(originals, GO, set()) == [*originals[:2], GO]
    assert reserve(originals[:1], GO, set()) == [originals[0], GO]
    assert reserve(originals, GO, {key(GO)}) is originals
    complete = [GO, *originals[:2]]
    assert reserve(complete, GO, set()) is complete
