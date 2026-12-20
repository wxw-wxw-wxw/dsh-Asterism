"""SQLite-only candidate selection for the keyword coverage experiment."""

from compare_knowledge_keyword_coverage import LIMIT, MIN_MATCHES, coverage_terms
from sqlalchemy import and_, case, func, select

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.services.knowledge_keyword_search import source_view, text_term_flags


def sqlite_keyword_coverage(session, query):
    """Score current normalized text and hydrate just the selected source rows."""
    terms = coverage_terms(query)
    if len(terms) < MIN_MATCHES:
        return []
    chunk, version, document = KnowledgeChunk, KnowledgeVersion, KnowledgeDocument
    text = chunk.search_text
    joined = func.replace(func.replace(text, "\n\n", " "), "\n", "")
    direct_counts, total_counts = [], []
    for term in terms:
        direct, soft = text_term_flags(text, joined, term)
        direct_count = case((direct, 1), else_=0)
        direct_counts.append(direct_count)
        total_counts.append(case((direct, 1), (soft, 1), else_=0))

    # Materialize only IDs and scores so SQLite can reuse the calculated values for filtering and sorting.
    scored = (select(chunk.document_id, chunk.version, chunk.number, version.filename,
                     sum(total_counts).label("matched"), sum(direct_counts).label("direct"))
              .join(document, and_(document.id == chunk.document_id, document.current_version == chunk.version))
              .join(version, and_(version.document_id == chunk.document_id, version.version == chunk.version))
              .cte("scored").prefix_with("MATERIALIZED"))
    order = (scored.c.matched.desc(), scored.c.direct.desc(), scored.c.filename, scored.c.number, scored.c.document_id)
    selected = (select(scored).where(scored.c.matched >= MIN_MATCHES).order_by(*order).limit(LIMIT).subquery())
    sources = (select(document, version, chunk)
               .select_from(selected)
               .join(chunk, and_(chunk.document_id == selected.c.document_id, chunk.version == selected.c.version,
                                 chunk.number == selected.c.number))
               .join(document, document.id == chunk.document_id)
               .join(version, and_(version.document_id == chunk.document_id, version.version == chunk.version))
               .order_by(selected.c.matched.desc(), selected.c.direct.desc(), selected.c.filename,
                         selected.c.number, selected.c.document_id))
    return [source_view(*row) for row in session.execute(sources)]
