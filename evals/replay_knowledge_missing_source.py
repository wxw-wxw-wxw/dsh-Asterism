"""Plan an evaluation-only second lookup for an explicit missing document source."""

import re


PRODUCT = re.compile(r"(?<![A-Za-z0-9_])(?:PostgreSQL|Postgres|Gin|Go)(?![A-Za-z0-9_])")
TECHNICAL = re.compile(r"(?<![A-Za-z0-9_])[A-Z][A-Za-z0-9_]*(?![A-Za-z0-9_])")
API = re.compile(r"(?<![A-Za-z0-9_.])(?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Z][A-Za-z0-9_]*(?![A-Za-z0-9_.])")
SEPARATE = re.compile(r"各自|分别|两份|结合|对照|\b(?:respectively|both documents)\b", re.I)
PRIVATE = re.compile(r"生产|线上|实际生效|真实.*(?:耗时|数值)|部署(?:值|配置)|\b(?:production|deployment)\b", re.I)
TOPICS = (
    (re.compile(r"\bFOR\s+UPDATE\b", re.I), re.compile(r"行锁|row.level lock", re.I), "Row-Level Locks"),
    (re.compile(r"\bSERIALIZABLE\b", re.I), re.compile(r"\bSERIALIZABLE\b", re.I), "Serializable Isolation Level"),
)


def products(text):
    return {"postgresql" if word == "Postgres" else word.lower() for word in PRODUCT.findall(text)}


def technical_words(text):
    return set(TECHNICAL.findall(text)) - {"Go", "Gin", "Postgres", "PostgreSQL"}


def followup_topic(question, missing):
    if missing == "postgresql":
        options = [topic for command, context, topic in TOPICS if command.search(question) and context.search(question)]
        return options[0] if len(options) == 1 else None
    clauses = re.split(r"[，,。！？?；;\n]", question)
    choices = {term for clause in clauses if products(clause) == {missing}
               for term in API.findall(clause) if "." in term or re.search(r"[a-z][A-Z]", term)}
    return next(iter(choices)) if len(choices) == 1 else None


def missing_source_followup(question, first_query, first_hits, second_query):
    """Redirect a repeated source, using only the question and candidates already delivered."""
    requested = products(question)
    if len(requested) != 2 or not SEPARATE.search(question) or PRIVATE.search(question):
        return None
    covered = {hit.get("source_product") for hit in first_hits} & requested
    if len(covered) != 1:
        return None
    missing, = requested - covered
    named = products(second_query)
    if missing in named or not (named & covered or technical_words(first_query) & technical_words(second_query)):
        return None
    topic = followup_topic(question, missing)
    if topic and not (technical_words(topic) & technical_words(second_query)):
        return missing, topic
    return None
