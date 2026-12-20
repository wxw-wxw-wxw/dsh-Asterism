from replay_knowledge_missing_source import missing_source_followup


QUESTION = "Go 用 db.Conn 拿到连接，在 PostgreSQL 事务里用 SELECT FOR UPDATE。按各自文档，Conn.Close 做什么？何时释放行锁？"
GO = [{"source_product": "go"}]
PG = [{"source_product": "postgresql"}]


def test_redirects_a_repeated_source_to_a_topic_present_in_the_question():
    assert missing_source_followup(QUESTION, "Conn.Close database/sql", GO, "func (*Conn) Close returns pool") == (
        "postgresql", "Row-Level Locks")


def test_preserves_a_followup_already_aimed_at_the_missing_source():
    assert missing_source_followup(QUESTION, "Conn.Close database/sql", GO, "PostgreSQL FOR UPDATE") is None
    assert missing_source_followup(QUESTION, "Conn.Close database/sql", GO, "FOR UPDATE lock released") is None


def test_does_not_redirect_private_or_ambiguous_questions_or_missing_first_results():
    retry = "Go Conn.Close returns connection"
    assert missing_source_followup(QUESTION, "Conn.Close", [], retry) is None
    assert missing_source_followup(QUESTION, "Conn.Close", GO + PG, retry) is None
    assert missing_source_followup(QUESTION + " 我要生产环境的实际值。", "Conn.Close", GO, retry) is None
    assert missing_source_followup("Go Conn.Close", "Conn.Close", GO, retry) is None
