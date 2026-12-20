"""Local-only Uvicorn entry point for the prior combined-keyword evaluation arm."""

from functools import partial

from app.api import knowledge
from app.main import app as app
from app.services.knowledge_keyword_search import sqlite_combined_keyword_search


knowledge.sqlite_combined_keyword_search = partial(sqlite_combined_keyword_search, optimize=False)
