"""Keyword search and citation formatting for the Knowledge document library."""

import re
from unicodedata import normalize

from fastapi import HTTPException
from sqlalchemy import and_, case, false, func, literal, or_, select, true
from sqlalchemy.orm import Session

from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion
from app.schemas.retrieval import normalized
from app.services.knowledge import CJK_LITERAL, HYPHENATED_WORDS, document_query, fallback_term_candidate
from app.services.knowledge_source_scope import KnowledgeKeywordScope, KnowledgeSourceScope, soft_wrapped_body, source_fields


PROMPT_SEARCH_LIMIT = 3
MAX_SEARCH_TERMS = 12
KeywordScope = KnowledgeSourceScope | KnowledgeKeywordScope
MAX_FALLBACK_PASSAGES = 3
MIN_COVERAGE_TERMS = 2
UPPER_PHRASE = re.compile(r"\b[A-Z][A-Z0-9_]+(?:\s+[A-Z][A-Z0-9_]+)+\b")
QUALIFIED_API = re.compile(r"(?<![\w.])([a-z][a-z0-9_]*)\.([A-Z][A-Za-z0-9_]*)(?:\.([A-Z][A-Za-z0-9_]*))?(?![\w.])")
LOWER_QUALIFIED_API = re.compile(r"([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)(?:\.([a-z][a-z0-9_]*))?")
GO_NAME = re.compile(r"[a-z][a-z0-9_]*")
GO_COMPOUND_EXPORT = re.compile(r"[A-Z][A-Za-z0-9]+")
GO_EXPORT = re.compile(r"[A-Z][A-Za-z0-9_]*")
API_QUERY_EDGE = " `*?!。！\t\r\n"
INLINE_CODE_QUERY = re.compile(r"`([^`\r\n]+)`")
INLINE_CODE_SPAN = re.compile(r"(?<!\S)`([^`\r\n]+)`(?!\S)")
KEYWORD_LIST_PART = re.compile(r"[\w./:+@-]+")
KEYWORD_LIST_SEPARATOR = re.compile(r"、|,[ \t]+")
FORMATTED_QUERY_MODES = {"empty": 0, "single_term": 1, "multi_term_coverage": 2, "api_heading": 3, "exact": 3}


def plain_keyword_query(query: str, *, allow_embedded: bool = False) -> str | None:
    """Unwrap search-word formatting and keep ambiguous code syntax literal."""
    value = normalize("NFKC", query).strip()
    if code := INLINE_CODE_QUERY.fullmatch(value):
        plain = code[1].strip()
    else:
        # NFKC folds the fullwidth list separator into an ASCII comma, which needs a space.
        listed = normalize("NFKC", query.replace("，", "、")) if "，" in query else value
        parts = [part.strip() for part in KEYWORD_LIST_SEPARATOR.split(listed)]
        if (len(parts) > 1 and all(KEYWORD_LIST_PART.fullmatch(part) for part in parts)
                and any(char.isalpha() for char in value)):
            plain = " ".join(parts)
        elif allow_embedded:
            plain, count = INLINE_CODE_SPAN.subn(r"\1", value)
            if not count or "`" in plain:
                return None
        else:
            return None
    if 0 < len(document_query(normalized(plain))[1]) <= MAX_SEARCH_TERMS:
        return plain


def prefer_reformatted_keyword_result(original: dict, alternative: dict) -> bool:
    """A reformatted lookup may expand an API-only result if it keeps that declaration."""
    mode = original["retrieval"]["mode"]
    hits = alternative["matches"]
    if mode == "api_heading":
        heading = original["retrieval"]["heading_citation_id"]
        return len(hits) > 1 and any(hit["citation_id"] == heading for hit in hits)
    return bool(hits) and FORMATTED_QUERY_MODES[alternative["retrieval"]["mode"]] >= FORMATTED_QUERY_MODES[mode]


def checked_keyword_query(query: str) -> tuple[str, tuple[str, ...]]:
    """Give tool clients a fixed validation reason without reflecting the query."""
    phrase, terms = document_query(normalized(query))
    if not terms or len(terms) > MAX_SEARCH_TERMS:
        raise HTTPException(422, "Enter at most 12 space-separated search terms.",
                            headers={"X-Asterism-Knowledge-Error": "search_terms"})
    return phrase, terms


def standalone_go_api(normalized_query: str, pattern: re.Pattern[str] = QUALIFIED_API) -> re.Match[str] | None:
    """Accept a reference typed as a name, a bare call, or a standalone sentence."""
    name = normalized_query.strip(API_QUERY_EDGE).removesuffix(".").strip(API_QUERY_EDGE)
    name = re.sub(r"\(\s*\)$", "", name).rstrip()
    return pattern.fullmatch(name)


def is_qualified_api_lookup(query: str, *, allow_lowercase: bool = False) -> bool:
    named = normalize("NFKC", query)
    return bool(standalone_go_api(named) or allow_lowercase and standalone_go_api(named, LOWER_QUALIFIED_API))


def needs_combined_keyword_search(query: str) -> bool:
    """Keep combined ranking when there are fallback words or an explicit API definition."""
    terms = document_query(normalized(query))[1]
    # With no eligible term, the combined scan cannot return partial matches.
    if len(terms) > 1 and any(fallback_term_candidate(term) for term in terms):
        return True
    named = normalize("NFKC", query)
    return bool(QUALIFIED_API.search(named) or standalone_go_api(named))


def source_view(document: KnowledgeDocument, version: KnowledgeVersion, chunk: KnowledgeChunk) -> dict:
    return {"document_id": document.id, "filename": version.filename, "version": version.version,
            **source_fields(version),
            "is_current": document.current_version == version.version, "chunk": chunk.number,
            "section": chunk.section, "page": chunk.page, "extraction": chunk.extraction,
            "citation_id": f"{document.id}/v{version.version}/c{chunk.number}",
            "start_line": chunk.start_line, "end_line": chunk.end_line, "text": chunk.text}


def text_term_flags(text, joined, term):
    direct = func.instr(text, term) > 0
    soft = false()
    if CJK_LITERAL.fullmatch(term):
        soft = func.instr(joined, term) > 0
    elif HYPHENATED_WORDS.fullmatch(term):
        soft = func.instr(text, term.replace("-", " ")) > 0
    return direct, soft


def technical_phrase_score(query: str, search_text, prefer_repeats: bool):
    """Prefer a longer phrase, then reward repeats of a full query phrase up to four words."""
    patterns = {}
    complete_phrases = set()
    for match in UPPER_PHRASE.finditer(query):
        words = match.group().lower().split()
        for width in range(2, min(4, len(words)) + 1):
            for first in range(len(words) - width + 1):
                body = r"\s+".join(map(re.escape, words[first:first + width]))
                patterns[body] = width
                if prefer_repeats and width == len(words):
                    complete_phrases.add(body)
    if not patterns:
        return None
    scores = []
    for body, width in patterns.items():
        bounded = rf"(?<![a-z0-9_]){body}(?![a-z0-9_])"
        scores.append((search_text.regexp_match(bounded), width * 3))
        if body in complete_phrases:
            scores.extend((search_text.regexp_match(rf"(?s)(?:{bounded}.*?){{{extra}}}{bounded}"), width * 3 + extra)
                          for extra in (1, 2))
    return case(*sorted(scores, key=lambda pair: -pair[1]), else_=0)


def exact_go_symbol(query: str) -> str | None:
    """Resolve a single spelled-out exported name as a tie-break hint."""
    symbols = {word for word in normalize("NFKC", query).strip(" ?!。！").split()
               if GO_COMPOUND_EXPORT.fullmatch(word) and any(letter.islower() for letter in word)
               and any(letter.isupper() for letter in word[1:])}
    return symbols.pop() if len(symbols) == 1 else None


def go_definition_priority(terms, eligible_terms, search_name, source_product, section, *, match_case=False):
    """Require a distinct package reference before preferring its Go declaration heading."""
    packages = [term for term in terms if term != "go" and GO_NAME.fullmatch(term)]
    matches = []
    for name in eligible_terms:
        symbol = name.lower()
        if not GO_NAME.fullmatch(symbol):
            continue
        names = [re.escape(package) for package in packages if package != symbol]
        if not names:
            continue
        filename = rf"(?:^|[-_.])(?:{'|'.join(names)})\.[^.]+$"
        declared_name = re.escape(name) if match_case else rf"(?=[A-Z])(?i:{re.escape(symbol)})"
        heading = rf"(?:^| / )(?:func\s+(?:\(\*?\w+\)\s+)?|type\s+){declared_name}\b(?!.* / )"
        matches.append(and_(search_name.regexp_match(filename), section.regexp_match(heading)))
    if matches:
        return case((and_(source_product == "go", or_(*matches)), 1), else_=0)


def exact_go_definition_priority(query, terms, source):
    """Share the declaration tie-break between the two prompt keyword routes."""
    if (not source or source.product in (None, "go")) and (symbol := exact_go_symbol(query)):
        return go_definition_priority(terms, (symbol,), KnowledgeVersion.search_name, KnowledgeVersion.source_product,
                                      KnowledgeChunk.section, match_case=True)


def current_chunks(statement, source):
    chunk, version, document = KnowledgeChunk, KnowledgeVersion, KnowledgeDocument
    return (statement.select_from(chunk)
            .join(document, and_(document.id == chunk.document_id, document.current_version == chunk.version))
            .join(version, and_(version.document_id == chunk.document_id, version.version == chunk.version))
            .where(*(source.conditions() if source else ())))


def api_heading_match(session: Session, query: str, source: KeywordScope | None) -> dict | None:
    """Resolve an explicit Go API only when its current, in-scope package heading is unique."""
    named = normalize("NFKC", query)
    standalone = standalone_go_api(named)
    lowercase = standalone_go_api(named, LOWER_QUALIFIED_API) if not standalone and source and source.product == "go" else None
    # findall uses an empty string for the optional method, while Match.groups uses None.
    explicit = standalone or lowercase
    symbols = {explicit.groups("")} if explicit else set(QUALIFIED_API.findall(named))
    if len(symbols) != 1 or (source and source.product not in (None, "go")):
        return None
    package, symbol, method = symbols.pop()
    package_name = rf"(?:^|[-_.]){re.escape(package)}(?:[-_.]|$)"
    name = rf"(?=[A-Z])(?ai:{re.escape(symbol)})" if lowercase else re.escape(symbol)
    method_name = rf"(?=[A-Z])(?ai:{re.escape(method)})" if lowercase else re.escape(method)
    declaration = (rf"func\s+\(\*?{name}\)\s+{method_name}" if method else rf"(?:type|func)\s+{name}")
    return unique_go_heading(session, source, method or symbol, declaration, r"(?=\s|$)",
                             KnowledgeVersion.search_name.regexp_match(package_name), case_insensitive=bool(lowercase))


def scoped_go_symbol_heading(session: Session, query: str, source: KeywordScope | None) -> dict | None:
    """Prefer an unqualified Go symbol only after an explicit edition has narrowed the source."""
    if not source or source.product != "go":
        return None
    symbol = normalize("NFKC", query).strip()
    if not GO_EXPORT.fullmatch(symbol):
        return None
    declaration = rf"(?:type\s+|func\s+(?:\(\*?\w+\)\s+)?){re.escape(symbol)}"
    return unique_go_heading(session, source, symbol, declaration, r"\b")


def scoped_section_heading(session: Session, query: str, source: KeywordScope | None) -> dict | None:
    """Resolve a literal section title only when its Markdown heading occurs once in the selected edition."""
    if not source or source.product not in {"postgresql", "gin"}:
        return None
    title = " ".join(normalized(query).split())
    if len(title) < 4 or " / " in title:
        return None
    label = r"[ \t]+".join(map(re.escape, title.split()))
    numbered_title = rf"(?:(?:\d+\.)+[ \t]+)?{label}"
    section = rf"(?i:(?:^| / ){numbered_title}$)"
    heading = unique_markdown_heading(session, source, section, rf"{numbered_title}(?:[ \t]+#+)?[ \t]*(?:\n|$)")
    if heading and normalized(heading["filename"].rsplit(".", 1)[0]) != title:
        return heading


def postgres_synopsis(session: Session, query: str, source: KeywordScope, *, trailing=False) -> dict | None:
    """Find a unique, fenced command declaration inside the requested PostgreSQL edition."""
    if source.product != "postgresql":
        return None
    words = normalized(query).strip(API_QUERY_EDGE).split()
    # Resolve both ends jointly. Two matching commands make the lookup ambiguous.
    edges = words[:1] + (words[-1:] if trailing else [])
    names = sorted({word for word in edges if re.fullmatch(r"[a-z]{3,20}", word)})
    if not names:
        return None
    # Match the command at the start of the grammar, never a nested clause or a usage example.
    # The optional WITH prefix is part of PostgreSQL's statement syntax.
    label = r"(?:synopsis|语法)"
    title = (rf"{label}(?:[ \t]+#+)?[ \t]*\r?\n\s*(?:`{{3,}}|~{{3,}})(?:text|sql|pgsql)?[ \t]*\r?\n"
             rf"\s*(?:\[[ \t]*with\b[^\r\n]*\][ \t]*\r?\n\s*)?(?:{'|'.join(names)})\b")
    return unique_markdown_heading(session, source, rf"(?i:(?:^| / ){label}$)", title)


def unique_go_heading(session, source, symbol, declaration, ending, *conditions, case_insensitive=False):
    section = rf"(?:^| / ){declaration}{ending}(?!.* / )"
    # The case-sensitive declaration pattern always contains this literal name.
    name_source = func.lower(KnowledgeChunk.section) if case_insensitive else KnowledgeChunk.section
    contains_name = func.instr(name_source, symbol) > 0
    return unique_markdown_heading(session, source, section, declaration.lower() + ending,
                                   KnowledgeVersion.source_product == "go", contains_name, *conditions)


def unique_markdown_heading(session, source, section_pattern, title_pattern, *conditions):
    # The text check counts distinct physical headings even if they share the same stored section path.
    chunk, version, document = KnowledgeChunk, KnowledgeVersion, KnowledgeDocument
    heading = rf"^ {{0,3}}#{{1,6}}[ \t]+{title_pattern}"
    matches = session.execute(current_chunks(select(document, version, chunk), source).where(
        *conditions, chunk.section.regexp_match(section_pattern), chunk.search_text.regexp_match(heading),
    ).limit(2)).all()
    return source_view(*matches[0]) if len(matches) == 1 else None


def sqlite_combined_keyword_search(session: Session, query: str, source: KeywordScope | None = None,
                                   *, optimize: bool = True, precision_ranking: bool = True,
                                   coverage_products: tuple[str, ...] = ()) -> dict:
    """Apply keyword rules within one snapshot. Offline replays can select the prior ranking."""
    phrase, terms = checked_keyword_query(query)
    chunk, version, document = KnowledgeChunk, KnowledgeVersion, KnowledgeDocument
    text = chunk.search_text
    joined = soft_wrapped_body(text)
    fields = [chunk.document_id, chunk.version, chunk.number, version.filename, version.search_name,
              case((func.instr(text, phrase) > 0, 8), else_=0).label("phrase_score")]
    exact_definition = None
    if optimize and precision_ranking:
        fields.append(version.source_product)
        exact_definition = exact_go_definition_priority(query, terms, source)
        if exact_definition is not None:
            fields.append(exact_definition.label("exact_go_definition"))
    for index, term in enumerate(terms):
        direct, soft = text_term_flags(text, joined, term)
        fields.append(case((direct, 2), (soft, 1), else_=0).label(f"term_{index}"))
    # Keep only keys and scores in the shared scan. Load source text after ranking.
    candidates = current_chunks(select(*fields), source)
    if coverage_products:
        # Restrict the fallback pool before computing frequencies or selecting the top three.
        candidates = candidates.where(version.source_product.in_(coverage_products))
    scored = candidates.cte("scored").prefix_with("MATERIALIZED")
    key = (scored.c.document_id, scored.c.version, scored.c.number)
    flags = [scored.c[f"term_{index}"] for index in range(len(terms))]
    exact_filter = and_(*(or_(flag > 0, func.instr(scored.c.search_name, term) > 0)
                          for flag, term in zip(flags, terms, strict=True)))
    exact_order = ((scored.c.phrase_score + sum(flags)).desc(), scored.c.document_id, scored.c.number)
    if exact_definition is not None:
        exact_order = (exact_order[0], scored.c.exact_go_definition.desc(), *exact_order[1:])
    exact = (select(*key, func.row_number().over(order_by=exact_order).label("rank"))
             .where(exact_filter).order_by(*exact_order).limit(PROMPT_SEARCH_LIMIT).cte("exact"))

    eligible = [(term, flag) for term, flag in zip(terms, flags, strict=True) if fallback_term_candidate(term)]
    frequencies = [func.count(case((flag > 0, 1))).label(f"n{index}") for index, (_, flag) in enumerate(eligible)]
    counts = select(func.count().label("total"), *frequencies).select_from(scored).cte("counts").prefix_with("MATERIALIZED")
    multi = select(*key, literal(0).label("rank")).where(false()).cte("multi")
    if len(eligible) >= MIN_COVERAGE_TERMS:
        count = sum(case((flag > 0, 1), else_=0) for _, flag in eligible)
        direct = sum(case((flag == 2, 1), else_=0) for _, flag in eligible)
        multi_order = (count.desc(), direct.desc(), scored.c.filename, scored.c.number, scored.c.document_id)
        multi_source = scored
        if optimize:
            # Frequencies are counted across the current, already scoped passages, including those outside the top three.
            weights = select(*(1 + func.knowledge_log2((counts.c.total + 1.0) / (counts.c[stat.name] + 1))
                               for stat in frequencies)).cte("weights").prefix_with("MATERIALIZED")
            rarity = sum(case((flag > 0, weight), else_=0)
                         for (_, flag), weight in zip(eligible, weights.c, strict=True))
            multi_order = (rarity.desc(), *multi_order)
            multi_source = multi_source.join(weights, true())
            phrase_score = technical_phrase_score(query, text, precision_ranking)
            definition = (go_definition_priority(terms, (term for term, _ in eligible), scored.c.search_name,
                                                 scored.c.source_product, chunk.section)
                          if precision_ranking else None)
            preferences = tuple(score.desc() for score in (phrase_score, definition) if score is not None)
            if preferences:
                multi_order = (*preferences, *multi_order)
                multi_source = multi_source.join(chunk, and_(chunk.document_id == key[0], chunk.version == key[1],
                                                             chunk.number == key[2]))
        multi = (select(*key, func.row_number().over(order_by=multi_order).label("rank"))
                 .select_from(multi_source)
                 .where(~select(exact.c.document_id).exists(), count >= MIN_COVERAGE_TERMS)
                 .order_by(*multi_order).limit(PROMPT_SEARCH_LIMIT).cte("multi"))

    single = select(*key, literal(0).label("rank"), literal(None).label("term")).where(false()).cte("single")
    if len(terms) >= 2 and eligible:
        choices = [select(literal(index).label("term_index"), counts.c[f"n{index}"].label("hits"))
                   .where(counts.c[f"n{index}"].between(1, MAX_FALLBACK_PASSAGES))
                   for index, _ in enumerate(eligible)]
        choices = choices[0].union_all(*choices[1:]).subquery()
        choice = select(choices.c.term_index).order_by(choices.c.hits, choices.c.term_index).limit(1).scalar_subquery()
        strength = case({i: flag for i, (_, flag) in enumerate(eligible)}, value=choice, else_=0)
        word = case({i: term for i, (term, _) in enumerate(eligible)}, value=choice)
        single_order = (strength.desc(), scored.c.document_id, scored.c.number)
        single = (select(*key, func.row_number().over(order_by=single_order).label("rank"), word.label("term"))
                  .where(~select(exact.c.document_id).exists(), ~select(multi.c.document_id).exists(), strength > 0)
                  .order_by(*single_order)
                  .limit(min(PROMPT_SEARCH_LIMIT, MAX_FALLBACK_PASSAGES)).cte("single"))

    selections = [select(*group.c, literal(None).label("term"), literal(mode).label("mode"))
                  for group, mode in ((exact, "exact"), (multi, "multi_term_coverage"))]
    selections.append(select(*single.c, literal("single_term").label("mode")))
    selected = selections[0].union_all(*selections[1:]).subquery()
    sources = (select(document, version, chunk, selected.c.mode, selected.c.term)
               .select_from(selected)
               .join(chunk, and_(chunk.document_id == selected.c.document_id, chunk.version == selected.c.version,
                                 chunk.number == selected.c.number))
               .join(document, document.id == chunk.document_id)
               .join(version, and_(version.document_id == chunk.document_id, version.version == chunk.version))
               .order_by(selected.c.rank))
    rows = session.execute(sources).all()
    retrieval = {"mode": rows[0].mode if rows else "empty"}
    if retrieval["mode"] == "single_term":
        retrieval["term"] = rows[0].term
    matches = [source_view(*row[:3]) for row in rows]
    mode = retrieval["mode"]
    standalone_api_lookup = mode == "exact" and is_qualified_api_lookup(query)
    if optimize and not coverage_products and (standalone_api_lookup or mode in {"multi_term_coverage", "empty"}):
        heading = api_heading_match(session, query, source)
        if heading and all(hit["citation_id"] != heading["citation_id"] for hit in matches):
            matches = [*matches[:PROMPT_SEARCH_LIMIT - 1], heading]
            retrieval["heading_citation_id"] = heading["citation_id"]
            if mode == "empty":
                retrieval["mode"] = "api_heading"
    return {"matches": matches, "retrieval": retrieval}
