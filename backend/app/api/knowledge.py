from hashlib import sha256
from pathlib import PurePath
import sqlite3
from typing import Annotated, Literal
from unicodedata import normalize
from urllib.parse import quote
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import and_, case, func, join, or_, select

from app.api.engineering import ServiceDependency
from app.schemas.libraries import NativeSessionId
from app.config import knowledge_combined_search_enabled, knowledge_navigation_filter_enabled
from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgePrompt, KnowledgeVersion
from app.models.memory import utc_now
from app.schemas.engineering import Label, as_utc
from app.schemas.retrieval import normalized
from app.services.knowledge import (CJK_LITERAL, HYPHENATED_WORDS, MAX_KNOWLEDGE_BYTES,
                                    fallback_term_candidate, split_document)
from app.services.knowledge_go_definition import query_go_definition
from app.services.knowledge_documents import passages, rank_documents
from app.services.knowledge_keyword_search import (MAX_FALLBACK_PASSAGES, PROMPT_SEARCH_LIMIT, KeywordScope,
                                                   api_heading_match, checked_keyword_query,
                                                   exact_go_definition_priority, is_qualified_api_lookup,
                                                   needs_combined_keyword_search, plain_keyword_query,
                                                   postgres_synopsis, prefer_reformatted_keyword_result,
                                                   scoped_go_symbol_heading, source_view,
                                                   scoped_section_heading, sqlite_combined_keyword_search)
from app.services.knowledge_navigation import omit_navigation_from_results
from app.services.knowledge_pdf import KnowledgePdfError, pdf_pages
from app.services.knowledge_source_scope import (KnowledgeKeywordScope, KnowledgeSourceScope, soft_wrapped_body,
                                                 source_fields, source_scope)
from app.services.knowledge_vector_search import KnowledgeIndexPending
from app.services.knowledge_vector_cleanup import enqueue_knowledge_vector_cleanup


router = APIRouter(prefix="/knowledge", tags=["knowledge"])
KNOWLEDGE_PROMPT_PREFIX = "6b6e6f77-6c67"
Version = Annotated[int, Query(ge=1, le=9007199254740991)]
SearchTerm = Annotated[Label, Query(max_length=200)]


async def document_bytes(request: Request) -> bytes:
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/octet-stream":
        raise HTTPException(415, "Expected a binary file upload.")
    data = bytearray()
    async for block in request.stream():
        if len(data) + len(block) > MAX_KNOWLEDGE_BYTES:
            raise HTTPException(413, "Knowledge uploads are limited to 16 MiB.")
        data.extend(block)
    return bytes(data)


def document_view(document: KnowledgeDocument, version: KnowledgeVersion) -> dict:
    return {"id": document.id, "name": document.name, "current_version": document.current_version,
            "filename": version.filename, "chunk_count": version.chunk_count,
            **source_fields(version),
            "updated_at": as_utc(document.updated_at)}


@router.get("/documents")
def documents(service: ServiceDependency, response: Response, offset: Annotated[int, Query(ge=0, le=9999999)] = 0):
    response.headers["Cache-Control"] = "no-store"
    db = service.repository.session
    rows = db.execute(select(KnowledgeDocument, KnowledgeVersion).join(KnowledgeVersion, and_(
        KnowledgeVersion.document_id == KnowledgeDocument.id, KnowledgeVersion.version == KnowledgeDocument.current_version,
    )).order_by(KnowledgeDocument.updated_at.desc(), KnowledgeDocument.id).offset(offset).limit(21)).all()
    return {"documents": [document_view(*row) for row in rows[:20]], "next_offset": offset + 20 if len(rows) > 20 else None}


@router.post("/documents")
def upload_document(service: ServiceDependency, response: Response, body: Annotated[bytes, Depends(document_bytes)],
                    filename: Annotated[Label, Query(max_length=255)], document_id: UUID | None = None,
                    expected_version: Annotated[int | None, Query(ge=1, le=9007199254740991)] = None,
                    source_product: str | None = None, source_release: str | None = None,
                    clear_source_label: bool = False):
    response.headers["Cache-Control"] = "no-store"
    if (document_id is None) != (expected_version is None):
        raise HTTPException(422, "A replacement requires a document and its expected version.")
    filename = normalize("NFC", filename)
    extension = PurePath(filename).suffix.lower()
    if any(char in "/\\:" or ord(char) < 32 for char in filename) or extension not in (".md", ".txt", ".pdf"):
        raise HTTPException(415, "Only .pdf and UTF-8 .txt or .md files are supported.")
    digest = sha256(body).hexdigest()
    repo = service.repository
    db = repo.session
    source = source_scope(source_product, source_release)
    if clear_source_label and (source is not None or document_id is None):
        raise HTTPException(422, "Clearing the source label requires a replacement and no new label.")

    def target():
        document = db.get(KnowledgeDocument, str(document_id)) if document_id else db.scalar(
            select(KnowledgeDocument).where(KnowledgeDocument.name == filename))
        if document_id and document is None:
            raise HTTPException(404, "Document not found.")
        if document is not None:
            latest = db.get(KnowledgeVersion, (document.id, document.current_version))
            previous_label = source_fields(latest)
            same_label = (not previous_label if clear_source_label
                          else source is None or previous_label == source.fields())
            if latest.sha256 == digest and latest.filename == filename and same_label:
                return document, latest
            if document.current_version != expected_version:
                raise HTTPException(409, "Document already exists or its version changed.")
        return document, None

    document, same = target()
    if same is not None:
        return document_view(document, same)
    db.rollback()  # Do not hold a transaction during extraction or external recognition.
    try:
        if extension == ".pdf":
            pages = pdf_pages(body)
        else:
            content = body.decode("utf-8-sig")
            if any(ord(char) < 32 and char not in "\n\r\t" for char in content):
                raise HTTPException(422, "The file must contain readable text.")
            pages = [(None, content, "text")]
    except UnicodeDecodeError as error:
        raise HTTPException(422, "The file must contain UTF-8 text.") from error
    except KnowledgePdfError as error:
        status = {"pdf-vision-failed": 502, "pdf-text-limit": 413}.get(error.code, 422)
        raise HTTPException(status, error.code) from error
    if sum(len(content) for _, content, _ in pages) > MAX_KNOWLEDGE_BYTES:
        raise HTTPException(413, "Extracted text exceeds the import limit.")
    chunks = [(page, method, chunk) for page, content, method in pages for chunk in split_document(
        content.replace("\r\n", "\n").replace("\r", "\n"), markdown=extension == ".md")]
    if not chunks:
        raise HTTPException(422, "The file must contain readable text.")
    with repo.write():
        document, same = target()
        if same is not None:
            return document_view(document, same)
        if document is not None:
            enqueue_knowledge_vector_cleanup(db, (document.id, document.current_version, 0))
            document.current_version += 1
            document.updated_at = utc_now()
        else:
            document = KnowledgeDocument(id=str(uuid4()), name=filename, current_version=1)
            db.add(document)
        db.flush()
        version = KnowledgeVersion(document_id=document.id, version=document.current_version, filename=filename,
                                   search_name=normalized(filename), sha256=digest, source=body, chunk_count=len(chunks),
                                   **(source.fields() if source else {}))
        db.add(version)
        db.flush()
        db.add_all(KnowledgeChunk(document_id=document.id, version=version.version, number=number,
                                  start_line=chunk.start_line, end_line=chunk.end_line, section=chunk.section,
                                  page=page, extraction=method, text=chunk.text, search_text=normalized(chunk.text))
                   for number, (page, method, chunk) in enumerate(chunks, 1))
    response.status_code = 201
    return document_view(document, version)


@router.delete("/documents/{document_id}", status_code=204)
def delete_document(document_id: UUID, expected_version: Version, service: ServiceDependency):
    repo = service.repository
    with repo.write():
        document = repo.session.get(KnowledgeDocument, str(document_id))
        if document is None:
            raise HTTPException(404, "Document not found.")
        if document.current_version != expected_version:
            raise HTTPException(409, "Document version changed.")
        enqueue_knowledge_vector_cleanup(repo.session, (document.id, document.current_version, 0))
        repo.session.delete(document)
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/ranked-documents")
def browse_ranked_documents(q: SearchTerm, service: ServiceDependency, request: Request, response: Response,
                            source_product: str | None = None, source_release: str | None = None):
    """User panel only. Agent navigation uses the separate prompt-authorized routes."""
    response.headers["Cache-Control"] = "no-store"
    _, vectors = getattr(request.app.state, "knowledge_vectors", ("disabled", None))
    return rank_documents(service.repository.session, None, q, source_scope(source_product, source_release), None, vectors)


@router.get("/search")
def search_documents(q: SearchTerm, service: ServiceDependency, request: Request, response: Response,
                     mode: Literal["keyword", "vector"] = "keyword",
                     source_product: str | None = None, source_release: str | None = None):
    response.headers["Cache-Control"] = "no-store"
    source = source_scope(source_product, source_release)
    if mode == "vector":
        return document_vector_results(request, service, q, 8, source=source)
    if source is None:
        return retrieve_documents(q, service, limit=8)

    session = service.repository.session
    connection = session.connection()
    owns_snapshot = not connection.connection.driver_connection.in_transaction
    if owns_snapshot:
        connection.exec_driver_sql("BEGIN")
    try:
        result = retrieve_documents(q, service, limit=8, source=source)
        status = "present" if result["matches"] or source.present(session) else "missing"
        return {**result, "source_scope": {**source.fields(), "status": status}}
    finally:
        if owns_snapshot:
            session.rollback()


@router.get("/vector-status")
def vector_status(service: ServiceDependency, request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    status, index = getattr(request.app.state, "knowledge_vectors", ("disabled", None))
    if index is None:
        return {"status": status}
    try:
        return index.status(service.repository.session)
    except Exception:
        return {"status": "unavailable"}


def document_vector_results(request, service, q, limit, verify=None, source: KnowledgeSourceScope | None = None):
    status, index = getattr(request.app.state, "knowledge_vectors", ("disabled", None))
    if index is None:
        raise HTTPException(503, "knowledge-vector-indexing" if status == "indexing" else "knowledge-vector-unavailable")
    try:
        return index.search(service.repository.session, q, limit, verify, source)
    except KnowledgeIndexPending:
        raise HTTPException(503, "knowledge-vector-indexing") from None
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "knowledge-vector-unavailable") from None


def document_language_hints(service: ServiceDependency, source: KeywordScope | None = None) -> list[str]:
    """Report writing systems in searchable passages without exposing document names or old versions."""
    current_text = select(KnowledgeChunk.search_text).join_from(KnowledgeChunk, KnowledgeDocument, and_(
        KnowledgeChunk.document_id == KnowledgeDocument.id, KnowledgeChunk.version == KnowledgeDocument.current_version,
    ))
    if source:
        current_text = current_text.join(KnowledgeVersion, and_(
            KnowledgeVersion.document_id == KnowledgeChunk.document_id, KnowledgeVersion.version == KnowledgeChunk.version,
        )).where(*source.conditions())
    han = KnowledgeChunk.search_text.bool_op("GLOB")("*[㐀-鿿]*")
    latin = KnowledgeChunk.search_text.bool_op("GLOB")("*[a-z][a-z][a-z][a-z]*")
    available = service.repository.session.execute(select(
        current_text.where(han).exists(), current_text.where(~han, latin).exists(),
    )).one()
    return [language for language, exists in zip(("zh", "en"), available, strict=True) if exists]


def prioritize_heading(result, heading):
    hits = result["matches"]
    citation = heading["citation_id"]
    if citation != hits[0]["citation_id"]:
        # DSH treats heading_citation_id as a reserved final slot, not a first-rank hint.
        result["matches"] = [heading, *[hit for hit in hits if hit["citation_id"] != citation]][:len(hits)]


def retrieve_documents(q: str, service: ServiceDependency, *, limit: int, fallback: bool = False,
                       source: KeywordScope | None = None):
    phrase, terms = checked_keyword_query(q)
    text, filename = KnowledgeChunk.search_text, KnowledgeVersion.search_name
    title_hits = [func.instr(filename, term) > 0 for term in terms]
    direct_hits = [func.instr(text, term) > 0 for term in terms]
    text_hits = direct_hits.copy()
    # Join soft line breaks while preserving paragraph boundaries. This also works for old versions.
    joined = soft_wrapped_body(text)
    for index, term in enumerate(terms):
        if CJK_LITERAL.fullmatch(term):
            text_hits[index] = or_(direct_hits[index], func.instr(joined, term) > 0)
        elif HYPHENATED_WORDS.fullmatch(term):
            text_hits[index] = or_(direct_hits[index], func.instr(text, term.replace("-", " ")) > 0)
    score = case((func.instr(text, phrase) > 0, 8), else_=0) + sum(
        case((direct, 2), (hit, 1), else_=0) for direct, hit in zip(direct_hits, text_hits, strict=True))
    current_chunks = join(KnowledgeChunk, KnowledgeVersion, and_(
        KnowledgeVersion.document_id == KnowledgeChunk.document_id, KnowledgeVersion.version == KnowledgeChunk.version,
    )).join(KnowledgeDocument, and_(
        KnowledgeDocument.id == KnowledgeVersion.document_id, KnowledgeDocument.current_version == KnowledgeVersion.version,
    ))
    conditions = source.conditions() if source else ()
    chunks = select(KnowledgeDocument, KnowledgeVersion, KnowledgeChunk).select_from(current_chunks).where(*conditions)
    db = service.repository.session
    exact = chunks.where(*(or_(title_hit, text_hit) for title_hit, text_hit in zip(title_hits, text_hits, strict=True)))
    order = (score.desc(),)
    if fallback and (definition := exact_go_definition_priority(q, terms, source)) is not None:
        order += (definition.desc(),)
    rows = db.execute(exact.order_by(*order, KnowledgeDocument.id, KnowledgeChunk.number).limit(limit)).all()
    result = {"matches": [source_view(*row) for row in rows]}
    if not fallback:
        return result
    result["retrieval"] = {"mode": "exact" if rows else "empty"}
    if not rows and is_qualified_api_lookup(q, allow_lowercase=source is not None and source.product == "go"):
        if heading := api_heading_match(db, q, source):
            return {"matches": [heading], "retrieval": {"mode": "api_heading", "heading_citation_id": heading["citation_id"]}}
    if rows:
        if len(terms) == 1 and (heading := scoped_go_symbol_heading(db, q, source)):
            prioritize_heading(result, heading)
        return result
    if len(terms) < 2:
        return result

    # Probe only literal terms already in the query, with a small cap on matching current passages.
    candidates = [(term, direct, hit) for term, direct, hit in zip(terms, direct_hits, text_hits, strict=True)
                  if fallback_term_candidate(term)]
    if not candidates:
        return result
    counts = db.execute(select(*(func.count(case((hit, 1))) for _, _, hit in candidates))
                        .select_from(current_chunks).where(*conditions)).one()
    eligible = [(count, index) for index, count in enumerate(counts) if 0 < count <= MAX_FALLBACK_PASSAGES]
    if not eligible:
        return result
    _, index = min(eligible)
    term, direct, hit = candidates[index]
    rows = db.execute(chunks.where(hit).order_by(direct.desc(), KnowledgeDocument.id, KnowledgeChunk.number)
                      .limit(min(limit, MAX_FALLBACK_PASSAGES)))
    result["matches"] = [source_view(*row) for row in rows]
    if result["matches"]:
        result["retrieval"] = {"mode": "single_term", "term": term}
    return result


@router.put("/sessions/{session_id}/prompts/{request_id}")
def grant_prompt(session_id: NativeSessionId, request_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    sid, rid = str(session_id), str(request_id)
    if request_id.version != 4 or not rid.startswith(KNOWLEDGE_PROMPT_PREFIX):
        raise HTTPException(422, "Invalid Knowledge prompt identity.")
    repo = service.repository
    with repo.write():
        service.session_library(sid)
        if repo.session.get(KnowledgePrompt, (sid, rid)) is None:
            repo.session.add(KnowledgePrompt(session_id=sid, request_id=rid))
    return {"session_id": sid, "request_id": rid, "library": {"id": "knowledge", "kind": "knowledge", "name": "Knowledge"}}


@router.get("/sessions/{session_id}/prompts/{request_id}")
def prompt_access(session_id: NativeSessionId, request_id: UUID, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    if service.repository.session.get(KnowledgePrompt, (str(session_id), str(request_id))) is None:
        raise HTTPException(404, "Knowledge was not selected for this prompt.")
    return {"session_id": str(session_id), "request_id": str(request_id)}


@router.get("/sessions/{session_id}/prompts/{request_id}/documents")
def prompt_documents(session_id: NativeSessionId, request_id: UUID, q: SearchTerm, service: ServiceDependency,
                     request: Request, response: Response, vector: bool = True,
                     source_product: str | None = None, source_release: str | None = None,
                     required_term: Annotated[list[str] | None, Query(max_length=3)] = None):
    def verify():
        prompt_access(session_id, request_id, service, response)

    verify()
    source = source_scope(source_product, source_release)
    _, vectors = getattr(request.app.state, "knowledge_vectors", ("disabled", None))
    return rank_documents(service.repository.session, verify, q, source, required_term, vectors if vector else None)


@router.get("/sessions/{session_id}/prompts/{request_id}/passages")
def prompt_passages(session_id: NativeSessionId, request_id: UUID, document_id: UUID, version: Version,
                    service: ServiceDependency, response: Response, start: Version = 1,
                    literal: Annotated[Label | None, Query(max_length=200)] = None,
                    locate: Annotated[Label | None, Query(max_length=200)] = None,
                    best: Annotated[list[int] | None, Query(max_length=2)] = None,
                    source_product: str | None = None, source_release: str | None = None,
                    required_term: Annotated[list[str] | None, Query(max_length=3)] = None):
    session = service.repository.session
    session.connection().exec_driver_sql("BEGIN")
    try:
        prompt_access(session_id, request_id, service, response)
        return passages(session, str(document_id), version, source_scope(source_product, source_release),
                        required_term, start, literal, best, locate)
    finally:
        session.rollback()


@router.get("/sessions/{session_id}/prompts/{request_id}/search")
def search_for_prompt(session_id: NativeSessionId, request_id: UUID, q: SearchTerm, service: ServiceDependency,
                      request: Request, response: Response, fallback: bool = False, language_hints: bool = False,
                      mode: Literal["keyword", "vector"] = "keyword",
                      source_product: str | None = None, source_release: str | None = None,
                      required_term: Annotated[list[str] | None, Query(max_length=3)] = None,
                      go_context: Annotated[str | None, Query(max_length=512)] = None,
                      sql_syntax: Literal["fill", "reserve"] | None = None,
                      coverage_product: Annotated[list[Literal["postgresql", "gin", "go"]] | None,
                                                  Query(max_length=3)] = None):
    source = source_scope(source_product, source_release)
    if required_term and (mode != "keyword" or any(not normalized(term).split() or len(term.strip()) > 96 for term in required_term)):
        raise HTTPException(422, "Supply up to three nonempty literal terms of at most 96 characters for keyword search.")
    keyword_scope = KnowledgeKeywordScope(source, tuple(required_term)) if required_term else source
    if mode == "vector":
        def verify():
            prompt_access(session_id, request_id, service, response)

        verify()
        return document_vector_results(request, service, q, PROMPT_SEARCH_LIMIT, verify, source)
    session = service.repository.session
    connection = session.connection()
    needs_snapshot = fallback or language_hints or keyword_scope is not None
    owns_snapshot = needs_snapshot and not connection.connection.driver_connection.in_transaction
    if owns_snapshot:
        # One SQLite snapshot for permission, term counts, passages and writing systems.
        connection.exec_driver_sql("BEGIN")
    try:
        prompt_access(session_id, request_id, service, response)
        if source and not source.present(session):
            return {"matches": [], "retrieval": {"mode": "empty"}, "source_scope": {**source.fields(), "status": "missing"}}
        combined = fallback and knowledge_combined_search_enabled()

        def lookup(query):
            if combined and needs_combined_keyword_search(query):
                return sqlite_combined_keyword_search(session, query, keyword_scope)
            return retrieve_documents(query, service, limit=PROMPT_SEARCH_LIMIT, fallback=fallback, source=keyword_scope)

        result = lookup(q)
        if fallback and result["retrieval"]["mode"] != "exact" and (
            plain := plain_keyword_query(q, allow_embedded=not result["matches"])
        ):
            # Original literal matches win. A second lookup uses the same snapshot and filters.
            alternative = lookup(plain)
            if prefer_reformatted_keyword_result(result, alternative):
                result, q = alternative, plain
        if knowledge_navigation_filter_enabled():
            result = omit_navigation_from_results(result)
        if fallback and result["retrieval"]["mode"] == "exact" and result["matches"]:
            if heading := scoped_section_heading(session, q, keyword_scope):
                prioritize_heading(result, heading)
        if fallback and go_context is not None and not required_term and not result["retrieval"].get("heading_citation_id"):
            if heading := query_go_definition(session, q, go_context, source):
                hits, citation = result["matches"], heading["citation_id"]
                if all(hit["citation_id"] != citation for hit in hits):
                    # Keep the existing top two candidates. The client protects the final definition slot.
                    result["matches"] = [*hits[:PROMPT_SEARCH_LIMIT - 1], heading]
                    result["retrieval"]["heading_citation_id"] = citation
                    if result["retrieval"]["mode"] == "empty":
                        result["retrieval"]["mode"] = "api_heading"
        if (fallback and sql_syntax and source and source.product == "postgresql"
                and (sql_syntax == "reserve" or (not required_term and len(result["matches"]) < PROMPT_SEARCH_LIMIT))):
            syntax = postgres_synopsis(session, q, keyword_scope, trailing=sql_syntax == "reserve")
            if syntax and all(hit["citation_id"] != syntax["citation_id"] for hit in result["matches"]):
                # A grammar can disprove the queried clause. Do not label it an exact clause match.
                result["matches"] = [*result["matches"][:PROMPT_SEARCH_LIMIT - 1], syntax]
                result["retrieval"] = {"mode": "sql_syntax", "syntax_citation_id": syntax["citation_id"],
                                       "original": result["retrieval"]}
        # Only fill a genuine keyword miss. Never replace a definition, relax required
        # terms, or spend another prompt slot. Keep the same authorization snapshot.
        if (fallback and coverage_product and not combined and not required_term and not result["matches"]
                and sqlite3.sqlite_version_info >= (3, 35, 0)
                and sum(map(fallback_term_candidate, checked_keyword_query(q)[1])) >= 2):
            partial = sqlite_combined_keyword_search(session, q, source, coverage_products=tuple(coverage_product))
            if partial["retrieval"]["mode"] == "multi_term_coverage":
                result = omit_navigation_from_results(partial) if knowledge_navigation_filter_enabled() else partial
        if source:
            result["source_scope"] = {**source.fields(), "status": "present"}
        if language_hints:
            result["language_hints"] = document_language_hints(service, keyword_scope)
        return result
    finally:
        if owns_snapshot:
            session.rollback()


@router.get("/sources/{document_id}/{version}/{chunk}")
def read_source(document_id: UUID, version: int, chunk: int, service: ServiceDependency, response: Response):
    response.headers["Cache-Control"] = "no-store"
    row = service.repository.session.execute(select(KnowledgeDocument, KnowledgeVersion, KnowledgeChunk)
        .join(KnowledgeVersion, KnowledgeVersion.document_id == KnowledgeDocument.id)
        .join(KnowledgeChunk, and_(KnowledgeChunk.document_id == KnowledgeVersion.document_id,
                                  KnowledgeChunk.version == KnowledgeVersion.version))
        .where(KnowledgeDocument.id == str(document_id), KnowledgeVersion.version == version,
               KnowledgeChunk.number == chunk)).one_or_none()
    if row is None:
        raise HTTPException(404, "Source not found.")
    return source_view(*row)


@router.get("/sources/by-location")
def source_by_location(service: ServiceDependency, response: Response,
                       filename: Annotated[Label, Query(max_length=255)], start_line: Version,
                       end_line: Annotated[int | None, Query(ge=1, le=9007199254740991)] = None,
                       version: Annotated[int | None, Query(ge=1, le=9007199254740991)] = None):
    """Resolve an exact text-document location without guessing its revision or chunk."""
    response.headers["Cache-Control"] = "no-store"
    filename = normalize("NFC", filename)
    end = start_line if end_line is None else end_line
    if end < start_line or any(c in "/\\:" or ord(c) < 32 for c in filename) or PurePath(filename).suffix.lower() not in (".md", ".txt"):
        raise HTTPException(422, "Invalid text source location.")
    document, revision, chunk = KnowledgeDocument, KnowledgeVersion, KnowledgeChunk
    # Keep revisions without a matching chunk in the result so a line range cannot choose between revisions.
    statement = (select(document, revision, chunk).select_from(revision)
                 .join(document, document.id == revision.document_id)
                 .outerjoin(chunk, and_(chunk.document_id == revision.document_id, chunk.version == revision.version,
                                        chunk.start_line <= start_line, chunk.end_line >= end, chunk.page.is_(None)))
                 .where(revision.filename == filename).limit(2))
    if version is not None:
        statement = statement.where(revision.version == version)
    rows = service.repository.session.execute(statement).all()
    if len(rows) > 1:
        raise HTTPException(409, "Source location is ambiguous.")
    if not rows or rows[0][2] is None:
        raise HTTPException(404, "Source location not found.")
    return source_view(*rows[0])


@router.get("/documents/{document_id}/original")
def original_document(document_id: UUID, version: Version, service: ServiceDependency):
    row = service.repository.session.get(KnowledgeVersion, (str(document_id), version))
    if row is None:
        raise HTTPException(404, "Document version not found.")
    # Keep uploaded documents as downloads. The host never renders user-supplied HTML or PDF scripts inline.
    return Response(row.source, media_type="application/octet-stream", headers={"Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Content-Disposition": "attachment; filename*=UTF-8''" + quote(row.filename)})
