"""Explicitly associate a legacy SQLite database with its original Chroma library."""

from argparse import ArgumentParser
from pathlib import Path

from app.config import chroma_directory
from app.database import SessionLocal, engine, init_db
from app.repositories.vector_index import ChromaEventIndex
from app.services.vector_store import VectorStorePairingError, bind_vector_store


def main() -> None:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-original", action="store_true", required=True,
                        help="Confirm that the configured Chroma library is the historical original.")
    parser.parse_args()

    directory = chroma_directory()
    if directory is None or not (directory / "chroma.sqlite3").is_file():
        parser.error("MEMORYHUB_CHROMA_PATH must point to the existing original Chroma library.")
    if not engine.url.database or not Path(engine.url.database).is_file():
        parser.error("MEMORYHUB_DATABASE_URL must select the existing SQLite database.")

    init_db()
    index = ChromaEventIndex(directory)
    with SessionLocal() as session:
        try:
            store_id = bind_vector_store(session, index, confirm_original=True)
        except VectorStorePairingError as error:
            parser.error(str(error))
    print(f"Confirmed Chroma store {store_id}.")


if __name__ == "__main__":
    main()
