import os
import sqlite3
from pathlib import Path


APP_NAME = "Asterism Local Core"
APP_VERSION = "0.1.0"

BACKEND_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATABASE_PATH = BACKEND_ROOT / "memoryhub.db"
DATABASE_URL = os.getenv(
    "MEMORYHUB_DATABASE_URL",
    f"sqlite:///{DEFAULT_DATABASE_PATH.as_posix()}",
)


def knowledge_combined_search_enabled() -> bool:
    # The combined query uses MATERIALIZED CTEs, available from SQLite 3.35.
    return os.getenv("MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH") == "1" and sqlite3.sqlite_version_info >= (3, 35, 0)


def knowledge_vector_search_enabled() -> bool:
    return os.getenv("MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH") == "1"


def library_event_vector_search_enabled() -> bool:
    return os.getenv("MEMORYHUB_EVENT_VECTOR_SEARCH") == "1"


def knowledge_navigation_filter_enabled() -> bool:
    return os.getenv("MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER") == "1"


def chroma_directory() -> Path | None:
    configured = os.getenv("MEMORYHUB_CHROMA_PATH", "").strip()
    if not configured:
        return None
    return (BACKEND_ROOT / Path(configured).expanduser()).resolve()


def local_embedding_config() -> tuple[str, str, Path] | None:
    model = os.getenv("MEMORYHUB_EMBEDDING_MODEL", "").strip()
    revision = os.getenv("MEMORYHUB_EMBEDDING_REVISION", "").strip()
    directory = os.getenv("MEMORYHUB_EMBEDDING_MODEL_DIR", "").strip()
    if not any((model, revision, directory)):
        return None
    if not all((model, revision, directory)):
        raise ValueError("Set the local embedding model, revision and model directory together.")
    return model, revision, (BACKEND_ROOT / Path(directory).expanduser()).resolve()
