from dataclasses import dataclass
import re

from fastapi import HTTPException
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.schemas.retrieval import normalized
from app.services.knowledge import CJK_LITERAL


HORIZONTAL_SPACE = r"[^\S\r\n\u2028\u2029]"
LITERAL_SEPARATOR = rf"(?:{HORIZONTAL_SPACE}+|{HORIZONTAL_SPACE}*(?:\r?\n|\u2028){HORIZONTAL_SPACE}*)"


@dataclass(frozen=True)
class KnowledgeSourceScope:
    product: str
    release: str

    def conditions(self):
        return KnowledgeVersion.source_product == self.product, KnowledgeVersion.source_release == self.release

    def fields(self) -> dict[str, str]:
        return {"source_product": self.product, "source_release": self.release}

    def present(self, session: Session) -> bool:
        documents = select(KnowledgeVersion.document_id).join(KnowledgeDocument, and_(
            KnowledgeDocument.id == KnowledgeVersion.document_id, KnowledgeDocument.current_version == KnowledgeVersion.version,
        )).where(*self.conditions())
        return bool(session.scalar(select(documents.exists())))


@dataclass(frozen=True)
class KnowledgeKeywordScope:
    """Narrow eligible chunks while retaining the original edition for availability checks."""

    source: KnowledgeSourceScope | None
    required: tuple[str, ...]

    @property
    def product(self) -> str | None:
        return self.source.product if self.source else None

    def conditions(self):
        conditions = list(self.source.conditions()) if self.source else []
        for term in self.required:
            words = normalized(term).split()
            if len(words) == 1 and CJK_LITERAL.fullmatch(words[0]):
                word = words[0]
                conditions.append(or_(func.instr(KnowledgeVersion.search_name, word) > 0,
                                      func.instr(soft_wrapped_body(KnowledgeChunk.search_text), word) > 0))
                continue
            left = r"(?<![a-z0-9_])" if re.match(r"[a-z0-9_]", words[0]) else ""
            right = r"(?![a-z0-9_])" if re.search(r"[a-z0-9_]$", words[-1]) else ""
            pattern = left + LITERAL_SEPARATOR.join(map(re.escape, words)) + right
            conditions.append(literal_requirement(max(words, key=len), pattern))
        return conditions


def literal_requirement(seed: str, pattern: str):
    """Skip the full boundary check when a necessary substring is absent."""
    filename, body = KnowledgeVersion.search_name, KnowledgeChunk.search_text
    return or_(*(case((func.instr(column, seed) > 0, column.regexp_match(pattern)), else_=False)
                 for column in (filename, body)))


def soft_wrapped_body(column):
    return func.replace(func.replace(column, "\n\n", " "), "\n", "")


def source_scope(product: str | None, release: str | None) -> KnowledgeSourceScope | None:
    if product is None and release is None:
        return None
    product, release = (product or "").strip().lower(), (release or "").strip()
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", product) or not re.fullmatch(r"[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}", release):
        raise HTTPException(422, "Specify both a product slug and an exact numeric source release.")
    return KnowledgeSourceScope("postgresql" if product == "pg" else product, release)


def source_fields(version: KnowledgeVersion) -> dict[str, str]:
    if version.source_product is None or version.source_release is None:
        return {}
    return {"source_product": version.source_product, "source_release": version.source_release}
