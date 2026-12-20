from collections import Counter
from collections.abc import Callable
from datetime import timedelta
from logging import getLogger
from threading import Event

from sqlalchemy.orm import Session

from app.models.event_vector_job import VectorReconciliationSchedule
from app.models.memory import utc_now
from app.repositories.engineering import EngineeringRepository
from app.repositories.vector_index import ChromaEventIndex
from app.schemas.engineering import as_utc
from app.services.vector_reconciliation import (
    VectorReconciliationReport, enqueue_orphan_cleanup, reconcile_vector_index, requeue_index_repairs,
)
from app.services.vector_store import VectorStorePairingError, require_vector_store


logger = getLogger(__name__)
SCAN_INTERVAL = timedelta(days=1)
SCHEDULE_RETRY_SECONDS = 60


def run_daily_vector_reconciliation(sessions: Callable[[], Session], index: ChromaEventIndex, stop: Event) -> None:
    """Scan on a durable daily schedule, independently of the exact cleanup queue."""
    while not stop.is_set():
        wait_seconds = SCHEDULE_RETRY_SECONDS
        try:
            wait_seconds = reserve_daily_scan(sessions, index)
            if wait_seconds == 0 and not stop.is_set():
                reconcile_daily(sessions, index, stop)
        except Exception as error:
            reason = str(error) if isinstance(error, VectorStorePairingError) else type(error).__name__
            logger.warning("Daily vector reconciliation deferred (%s).", reason)
        if wait_seconds:
            stop.wait(wait_seconds)


def reserve_daily_scan(sessions: Callable[[], Session], index: ChromaEventIndex) -> float:
    """Return the delay until the next scan, or reserve a due scan and return zero."""
    with sessions() as session:
        with EngineeringRepository(session).write():
            now = utc_now()
            schedule = session.get(VectorReconciliationSchedule, 1)
            if schedule is None:
                require_vector_store(session, index)
                session.add(VectorReconciliationSchedule(next_scan_at=now + SCAN_INTERVAL))
                return SCAN_INTERVAL.total_seconds()
            remaining = (as_utc(schedule.next_scan_at) - now).total_seconds()
            if remaining > 0:
                return remaining
            require_vector_store(session, index)
            # Reserve before the scan so a service crash cannot repeatedly restart the same daily pass.
            schedule.next_scan_at = now + SCAN_INTERVAL
            return 0


def reconcile_daily(sessions: Callable[[], Session], index: ChromaEventIndex, stop: Event) -> None:
    report = reconcile_vector_index(sessions, index)
    if stop.is_set():
        return
    if report.failures:
        logger.warning("Daily vector reconciliation found %s read failures and %s differences; repairs deferred.",
                       len(report.failures), len(report.differences))
        return

    # Whole collections or groups of anomalies need review. Only isolated, verified differences advance automatically.
    per_collection = Counter((item.target.project_id, item.target.space) for item in report.differences)
    isolated = VectorReconciliationReport(differences=tuple(
        item for item in report.differences if per_collection[item.target.project_id, item.target.space] == 1
    ))
    cleanup = enqueue_orphan_cleanup(sessions, index, isolated)
    repairs = () if stop.is_set() else requeue_index_repairs(sessions, index, isolated)
    queued = sum(item.status == "queued" for item in (*cleanup, *repairs))
    failed = sum(item.status == "failed" for item in (*cleanup, *repairs))
    review = len(report.differences) - queued
    if review:
        logger.warning("Daily vector reconciliation queued %s repairs; %s differences deferred (%s repair errors).",
                       queued, review, failed)
    else:
        logger.info("Daily vector reconciliation queued %s repairs.", queued)
