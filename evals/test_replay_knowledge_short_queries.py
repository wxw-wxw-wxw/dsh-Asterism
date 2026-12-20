import unittest

from replay_knowledge_short_queries import reduce_queries


class ShortQueryTests(unittest.TestCase):
    def test_reduction_keeps_versions_and_identifiers_in_original_order(self):
        self.assertEqual(reduce_queries("Explain PostgreSQL 关于 multiple conditions before MERGE 17"), (
            "Explain PostgreSQL multiple conditions before MERGE 17", "Explain PostgreSQL MERGE 17"))
        self.assertEqual(reduce_queries("Gin 跳过 /metrics LoggerWithConfig loggerwithconfig"), (
            "Gin /metrics LoggerWithConfig loggerwithconfig", "Gin /metrics LoggerWithConfig"))

    def test_leaves_queries_without_english_terms_or_with_too_many_protected_terms(self):
        self.assertEqual(reduce_queries("查询 17 的行为"), ("查询 17 的行为", "查询 17 的行为"))
        query = "GitHub net/http /metrics v1.25 MAX_LOCKS_PER_TRANSACTION detail"
        self.assertEqual(reduce_queries(query), (query, query))
