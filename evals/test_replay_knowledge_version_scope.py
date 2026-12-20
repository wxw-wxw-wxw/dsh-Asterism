import unittest

from replay_knowledge_version_scope import LABELLED_FILE, select_documents


class VersionScopeTests(unittest.TestCase):
    def test_product_and_edition_require_exact_match(self):
        names = ["go-1.25-context.md", "go-1.2-context.md", "gin-1.2-guide.md", "postgresql-17-merge.md"]
        labels = {name: LABELLED_FILE.fullmatch(name).groups() for name in names}
        self.assertEqual(select_documents(labels, "go", "1.2"), {"go-1.2-context.md"})
        self.assertEqual(select_documents(labels, "go", "1.25"), {"go-1.25-context.md"})
        self.assertEqual(select_documents(labels, "postgresql", "18"), set())

    def test_unlabelled_filenames_cannot_be_assigned_a_version_by_the_probe(self):
        self.assertIsNone(LABELLED_FILE.fullmatch("architecture-notes-v17.md"))
        self.assertIsNone(LABELLED_FILE.fullmatch("go-1.25-context.md.bak"))
