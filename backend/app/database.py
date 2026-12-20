from collections.abc import Generator
from math import log2
from sqlite3 import Connection

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import DATABASE_URL


class Base(DeclarativeBase):
    """Base class shared by local persistence models."""


def configure_sqlite_foreign_keys(db_engine: Engine) -> None:
    """Configure scope constraints and portable Knowledge ranking on every connection."""
    @event.listens_for(db_engine, "connect")
    def configure_connection(connection: Connection, _: object) -> None:
        # SQLite's math extension is optional, including on supported desktop builds.
        connection.create_function("knowledge_log2", 1, log2, deterministic=True)
        cursor = connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
        finally:
            cursor.close()


engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
)
configure_sqlite_foreign_keys(engine)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_db() -> Generator[Session, None, None]:
    """Provide one database session for a request."""
    with SessionLocal() as session:
        yield session


def init_db() -> None:
    """Initialize the schema and library catalog in one serialized transaction."""
    from app.models import Project
    from app.migrations import (KNOWLEDGE_SOURCE_SCHEMA_VERSION, LIBRARY_SCHEMA_VERSION, finish_library_upgrade,
                                upgrade_knowledge_sources, upgrade_library_scope)

    projects = Project.__table__
    with engine.connect() as connection:
        # SQLite requires this switch before BEGIN when rebuilding a parent table.
        connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
        try:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            version = connection.exec_driver_sql("PRAGMA user_version").scalar_one()
            if version not in (0, LIBRARY_SCHEMA_VERSION, KNOWLEDGE_SOURCE_SCHEMA_VERSION):
                raise RuntimeError(f"Unsupported MemoryHub SQLite schema version {version}.")
            if version == 0:
                upgrade_library_scope(connection, projects)
            Base.metadata.create_all(bind=connection)
            # This legacy table held only reproducible Knowledge embeddings. Chroma rebuilds from the retained chunks.
            connection.exec_driver_sql("DROP TABLE IF EXISTS knowledge_chunk_vectors")
            if version == 0:
                finish_library_upgrade(connection, projects)
            if version < KNOWLEDGE_SOURCE_SCHEMA_VERSION:
                upgrade_knowledge_sources(connection)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
