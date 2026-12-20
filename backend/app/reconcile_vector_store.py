"""Report SQLite and Chroma differences and optionally requeue maintenance work."""

from argparse import ArgumentParser
from dataclasses import asdict
from json import dumps
from pathlib import Path
from uuid import UUID

from app.config import chroma_directory
from app.database import SessionLocal, engine
from app.repositories.vector_index import ChromaEventIndex
from app.services.vector_reconciliation import (
    VectorReadFailure, VectorReconciliationReport, enqueue_orphan_cleanup, reconcile_vector_index, requeue_index_repairs,
    retry_failed_index_job,
)
from app.services.vector_store import VectorStorePairingError


def main() -> int:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--enqueue-orphans", action="store_true", help="Recheck orphan vectors and register cleanup tasks.")
    parser.add_argument("--requeue-event", type=UUID, metavar="EVENT_ID",
                        help="Requeue confirmed index differences for this one event.")
    parser.add_argument("--retry-failed-job", type=UUID, metavar="JOB_ID", help="Retry a bound failed index job.")
    args = parser.parse_args()

    directory = chroma_directory()
    if directory is None or not (directory / "chroma.sqlite3").is_file():
        parser.error("MEMORYHUB_CHROMA_PATH must point to the existing Chroma library.")
    if not engine.url.database or not Path(engine.url.database).is_file():
        parser.error("MEMORYHUB_DATABASE_URL must select the existing SQLite database.")

    cleanup = ()
    repairs = ()
    retry = None
    try:
        index = ChromaEventIndex(directory, validate_schema_only=True)
    except Exception as error:
        report = VectorReconciliationReport(failures=(VectorReadFailure("chroma_open", type(error).__name__),))
    else:
        report = reconcile_vector_index(SessionLocal, index)
        if args.enqueue_orphans:
            cleanup = enqueue_orphan_cleanup(SessionLocal, index, report)
        if args.requeue_event:
            event_report = VectorReconciliationReport(
                differences=tuple(difference for difference in report.differences
                                  if difference.target.event_id == args.requeue_event),
            )
            repairs = requeue_index_repairs(SessionLocal, index, event_report, allow_missing_collection=True)
        if args.retry_failed_job:
            try:
                status = retry_failed_index_job(SessionLocal, index, args.retry_failed_job)
                retry = {"job_id": args.retry_failed_job, "status": status}
            except Exception as error:
                code = str(error) if isinstance(error, VectorStorePairingError) else type(error).__name__
                retry = {"job_id": args.retry_failed_job, "status": "failed", "code": code}

    output = asdict(report)
    if args.enqueue_orphans:
        output["orphan_cleanup"] = [asdict(result) for result in cleanup]
    if args.requeue_event:
        output["index_repairs"] = [asdict(result) for result in repairs]
    if retry is not None:
        output["failed_index_retry"] = retry
    print(dumps(output, default=str, ensure_ascii=False, indent=2))
    failed = report.failures or any(result.status == "failed" for result in (*cleanup, *repairs))
    return 1 if failed or (retry is not None and retry["status"] == "failed") else 0


if __name__ == "__main__":
    raise SystemExit(main())
