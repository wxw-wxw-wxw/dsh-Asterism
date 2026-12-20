"""Versioned SQLite changes for the local event store."""

from sqlalchemy import MetaData, select
from sqlalchemy.engine import Connection
from sqlalchemy.schema import CreateTable


LIBRARY_SCHEMA_VERSION = 1
KNOWLEDGE_SOURCE_SCHEMA_VERSION = 2
LEGACY_PROJECT_COLUMNS = ("id", "name", "root_path", "capture_enabled", "created_at", "updated_at")


def upgrade_library_scope(connection: Connection, projects) -> None:
    """Preserve the parent table's name and IDs for all dependent foreign keys."""
    columns = {row[1] for row in connection.exec_driver_sql("PRAGMA table_info(projects)")}
    if not columns or columns == {*LEGACY_PROJECT_COLUMNS, "library_kind"}:
        return  # Fresh databases and schema-created test fixtures use the current model.
    if columns != set(LEGACY_PROJECT_COLUMNS):
        raise RuntimeError("Unrecognized projects schema. The library migration needs the existing project columns.")
    if connection.exec_driver_sql("""
        SELECT 1 FROM sqlite_schema WHERE tbl_name='projects' AND type IN ('index', 'trigger') AND sql IS NOT NULL
    """).first():
        raise RuntimeError("The projects table has an explicit index or trigger that needs migration review.")

    replacement = projects.to_metadata(MetaData(), name="projects_library_upgrade")
    connection.execute(CreateTable(replacement))
    names = ", ".join(LEGACY_PROJECT_COLUMNS)
    connection.exec_driver_sql(f"INSERT INTO projects_library_upgrade ({names}) SELECT {names} FROM projects")
    connection.exec_driver_sql("DROP TABLE projects")
    connection.exec_driver_sql("ALTER TABLE projects_library_upgrade RENAME TO projects")
    for index in projects.indexes:
        index.create(connection)


def finish_library_upgrade(connection: Connection, projects) -> None:
    if connection.execute(select(projects.c.id).where(projects.c.library_kind == "chat")).first() is None:
        connection.execute(projects.insert().values(name="Chat", library_kind="chat", capture_enabled=False))
    if connection.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
        raise RuntimeError("The library migration would leave invalid foreign keys.")
    connection.exec_driver_sql(f"PRAGMA user_version={LIBRARY_SCHEMA_VERSION}")


def upgrade_knowledge_sources(connection: Connection) -> None:
    """Label future imports without changing existing document revisions or citation IDs."""
    columns = {row[1] for row in connection.exec_driver_sql("PRAGMA table_info(knowledge_versions)")}
    if "source_product" not in columns:
        connection.exec_driver_sql("ALTER TABLE knowledge_versions ADD COLUMN source_product VARCHAR(64)")
    if "source_release" not in columns:
        connection.exec_driver_sql("ALTER TABLE knowledge_versions ADD COLUMN source_release VARCHAR(20)")
    connection.exec_driver_sql(f"PRAGMA user_version={KNOWLEDGE_SOURCE_SCHEMA_VERSION}")
