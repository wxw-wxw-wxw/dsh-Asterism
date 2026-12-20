import json
from hashlib import sha256

from sqlalchemy import select

from app.models.context_operation import (
    ContextOperation, OperationApplicationIntent, OperationEventRef, OperationParentRef,
    OperationRecoveryAttempt, OperationResolution, SessionRequestPause,
)
from app.models.engineering import EngineeringEvent, EventRecord
from app.models.event_stream import TurnReceipt
from app.repositories.context_operations import OperationRepository
from app.schemas.context_operations import (
    ApplicationIntentCreate, OperationAbortCreate, OperationCommitCreate, OperationCreate, PlanningInput,
)
from app.schemas.engineering import EventResponse, ProjectResponse, RecordResponse, json_identity
from app.schemas.turns import ReceiptResponse, StreamResponse
from app.services.engineering import (
    EngineeringConflictError, EngineeringNotFoundError, EngineeringService, EngineeringValidationError, canonical_root,
)


class OperationEvidenceGone(Exception):
    """A body was explicitly purged; retries must never recreate it."""


def serialized(model, value):
    return model.model_validate(value, from_attributes=True).model_dump(mode="json")


def equal(left, right):
    return json_identity(left) == json_identity(right)


def same_native_header(left, right):
    # The fixed DSH JSONL encoder materializes this omitted default on reopen.
    return equal({"delegationDepth": 0, **left}, {"delegationDepth": 0, **right})


class OperationService:
    """Freeze verified inputs and persist unresolved pause obligations for the adapter."""

    def __init__(self, core: EngineeringService):
        self.core = core
        self.repository = OperationRepository(core.repository.session)
        self.session = core.repository.session

    def operation(self, project_id, operation_id):
        self.core.project(project_id)
        row = self.repository.get(project_id, operation_id)
        if row is None:
            raise EngineeringNotFoundError("Operation was not found in this project.")
        return row

    def request_pause(self, project_id: str, session_id: str) -> SessionRequestPause | None:
        self.core.project(project_id)
        return self.repository.request_pause(project_id, session_id)

    def application_intent(self, project_id: str, operation_id: str) -> OperationApplicationIntent | None:
        self.operation(project_id, operation_id)
        return self.repository.application_intent(project_id, operation_id)

    def resolution(self, project_id: str, operation_id: str) -> OperationResolution | None:
        self.operation(project_id, operation_id)
        return self.repository.resolution(project_id, operation_id)

    def record_commit(self, project_id: str, operation_id: str, payload: OperationCommitCreate) -> OperationResolution:
        """Accept the adapter's barrier observation and clear only its pause, in one transaction."""
        with self.core.repository.write():
            operation = self.operation(project_id, operation_id)
            existing = self.repository.resolution(project_id, operation_id)
            fields = payload.model_dump()
            if existing is not None:
                if existing.state != "committed" or any(getattr(existing, key) != value for key, value in fields.items()):
                    raise EngineeringConflictError("Commit receipt cannot be overwritten.")
                return existing
            pause = self.repository.request_pause(project_id, operation.session_id)
            intent = self.repository.application_intent(project_id, operation_id)
            if pause is None or pause.operation_id != operation_id or intent is None:
                raise EngineeringConflictError("The operation must own the pause and have an application intent.")
            if (intent.session_id != operation.session_id or payload.evidence_sha256 != operation.evidence_sha256
                or payload.evidence_sha256 != intent.evidence_sha256 or payload.observed_seq != intent.expected_seq
                or payload.observed_payload_sha256 != intent.expected_payload_sha256):
                raise EngineeringConflictError("Commit observation differs from the application intent.")
            if not self.core.project(project_id).capture_enabled:
                raise EngineeringConflictError("Project recording is disabled.")
            self._available(project_id, operation_id)
            self._verified_body(operation)
            receipt = OperationResolution(project_id=project_id, session_id=operation.session_id,
                                          operation_id=operation_id, state="committed", **fields)
            self.session.add(receipt)
            self.session.delete(pause)
            self.session.flush()
            return receipt

    def abort_unapplied(self, project_id: str, operation_id: str, payload: OperationAbortCreate) -> OperationResolution:
        """Only the originating adapter can attest it never called append after saving an intent."""
        with self.core.repository.write():
            operation = self.operation(project_id, operation_id)
            if operation.evidence_sha256 != payload.evidence_sha256:
                raise EngineeringConflictError("Abort refers to different frozen evidence.")
            existing = self.repository.resolution(project_id, operation_id)
            if existing is not None:
                if existing.state != "aborted":
                    raise EngineeringConflictError("A committed operation cannot be aborted.")
                return existing
            pause = self.repository.request_pause(project_id, operation.session_id)
            if (pause is not None and pause.operation_id != operation_id
                or pause is None and payload.proof != "append_not_invoked"):
                raise EngineeringConflictError("Only the paused operation can be aborted.")
            if (payload.proof == "no_application_intent"
                and self.repository.application_intent(project_id, operation_id) is not None):
                raise EngineeringConflictError("An application intent may already have a native side effect.")
            receipt = OperationResolution(project_id=project_id, session_id=operation.session_id, operation_id=operation_id,
                                          evidence_sha256=operation.evidence_sha256, state="aborted")
            self.session.add(receipt)
            if pause is not None:
                self.session.delete(pause)
            self.session.flush()
            return receipt

    def reserve_recovery(self, project_id: str, operation_id: str) -> None:
        with self.core.repository.write():
            operation = self.operation(project_id, operation_id)
            pause = self.repository.request_pause(project_id, operation.session_id)
            if pause is None or pause.operation_id != operation_id:
                raise EngineeringConflictError("The operation does not own the session pause.")
            if not self.core.project(project_id).capture_enabled:
                raise EngineeringConflictError("Project recording is disabled.")
            self._available(project_id, operation_id)
            self._verified_body(operation)
            if self.session.get(OperationRecoveryAttempt, operation_id) is not None:
                raise EngineeringConflictError("Automatic recovery was already attempted.")
            self.session.add(OperationRecoveryAttempt(project_id=project_id, operation_id=operation_id))

    def record_application_intent(self, project_id: str, operation_id: str,
                                  payload: ApplicationIntentCreate) -> OperationApplicationIntent:
        with self.core.repository.write():
            operation = self.operation(project_id, operation_id)
            existing = self.repository.application_intent(project_id, operation_id)
            fields = payload.model_dump(exclude={"payload_hash_format"})
            if existing is not None:
                if any(getattr(existing, key) != value for key, value in fields.items()):
                    raise EngineeringConflictError("Application intent cannot be overwritten.")
                return existing
            pause = self.repository.request_pause(project_id, operation.session_id)
            if pause is None or pause.operation_id != operation_id:
                raise EngineeringConflictError("This operation must own the session pause.")
            if not self.core.project(project_id).capture_enabled:
                raise EngineeringConflictError("Project recording is disabled.")
            self._available(project_id, operation_id)
            document = self._verified_body(operation)
            if (payload.evidence_sha256 != operation.evidence_sha256
                or payload.expected_seq != len(document["planning_input"]["snapshot"]["events"])):
                raise EngineeringConflictError("Intent does not match the frozen operation basis.")
            intent = OperationApplicationIntent(project_id=project_id, session_id=operation.session_id,
                                                operation_id=operation_id, **fields)
            self.session.add(intent)
            self.session.flush()
            return intent

    def arm_request_pause(self, project_id: str, operation_id: str) -> SessionRequestPause:
        """Reserve a session before possible native changes. Only reconciliation may clear it."""
        with self.core.repository.write():
            operation = self.operation(project_id, operation_id)
            if self.repository.resolution(project_id, operation.id) is not None:
                raise EngineeringConflictError("A resolved operation cannot arm another pause.")
            existing = self.repository.request_pause(project_id, operation.session_id)
            if existing is not None:
                if existing.operation_id != operation.id:
                    raise EngineeringConflictError("This session already has an unresolved operation pause.")
                # A retry must return the durable obligation even if its evidence was later withdrawn.
                return existing
            if not self.core.project(project_id).capture_enabled:
                raise EngineeringConflictError("Project recording is disabled.")
            self._available(project_id, operation.id)
            pause = SessionRequestPause(project_id=project_id, session_id=operation.session_id,
                                        operation_id=operation.id)
            self.session.add(pause)
            self.session.flush()
            return pause

    def _available(self, project_id, operation_id):
        ids = self.repository.ancestors(project_id, operation_id)
        for identity in ids:
            if self.operation(project_id, identity).evidence_state != "available":
                raise OperationEvidenceGone("Operation evidence was purged.")
        refs = list(self.session.scalars(select(OperationEventRef).where(
            OperationEventRef.project_id == project_id, OperationEventRef.operation_id.in_(ids),
        )))
        if not refs or any(self.core.event(project_id, ref.event_id).status != "active" for ref in refs):
            raise EngineeringConflictError("Operation sources are not currently active.")

    def create(self, project_id: str, payload: OperationCreate):
        document = payload.model_dump(mode="json")
        document["parent_operation_ids"] = sorted(document["parent_operation_ids"])
        body = json_identity(document)
        request_hash = sha256(body.encode("utf-8")).hexdigest()
        operation_id = str(payload.operation_id)
        with self.core.repository.write():
            project = self.core.project(project_id)
            old = self.repository.get(project_id, operation_id)
            if old:
                if old.evidence_state == "purged":
                    raise OperationEvidenceGone("Operation evidence was purged; it cannot be recreated.")
                if old.evidence_sha256 != request_hash:
                    raise EngineeringConflictError("An operation's frozen evidence cannot be overwritten.")
                return old
            if not project.capture_enabled:
                raise EngineeringConflictError("Project recording is disabled.")
            plan = PlanningInput.model_validate(payload.planning_input)
            parents = document["parent_operation_ids"]
            event_ids = self._verify(project_id, plan, str(payload.candidate_event_id), payload.planning_input, parents)
            for parent in parents:
                self.operation(project_id, parent)
                self._available(project_id, parent)
            row = ContextOperation(id=operation_id, project_id=project_id, session_id=plan.scope.session_id,
                candidate_event_id=str(payload.candidate_event_id), stage="evidence_only", evidence_state="available",
                evidence_sha256=request_hash, evidence_body=body)
            self.session.add(row)
            self.session.flush()
            self.session.add_all(OperationEventRef(project_id=project_id, operation_id=operation_id, event_id=id)
                                 for id in event_ids)
            self.session.add_all(OperationParentRef(project_id=project_id, operation_id=operation_id, parent_operation_id=id)
                                 for id in document["parent_operation_ids"])
            self.session.flush()
        return row

    def _verify(self, project_id: str, plan: PlanningInput, candidate_id: str,
                original_input: dict, parents: list[str]) -> set[str]:
        project = self.core.project(project_id)
        scope, snapshot = plan.scope, plan.snapshot
        if (scope.project_id != project_id or snapshot.session["id"] != scope.session_id
            or canonical_root(scope.root_path) != project.root_path
            or canonical_root(scope.current_cwd) != project.root_path
            or canonical_root(snapshot.session["cwd"]) != project.root_path):
            raise EngineeringConflictError("Planning scope differs from the project.")
        if snapshot.session.get("origin") == "subagent":
            raise EngineeringConflictError("Subagent source is not supported.")
        raw = {item["seq"]: item for item in snapshot.events}
        records = list(self.session.scalars(select(EventRecord).where(
            EventRecord.project_id == project_id, EventRecord.dsh_session_id == scope.session_id,
        ).order_by(EventRecord.event_seq).limit(4097)))
        if not records or len(records) > 4096:
            raise EngineeringConflictError("Complete bounded archived sources are required.")
        archived = {record.event_seq: record for record in records}
        for record in records:
            if not same_native_header(record.source_header, snapshot.session) or not equal(record.raw_event, raw.get(record.event_seq)):
                raise EngineeringConflictError("The native source differs from its independent archive.")
        checkpoints = self._verified_checkpoints(project_id, plan, original_input, parents)
        archived_users = {json_identity(record.raw_event["data"]) for record in records
                          if record.event_type == "user/message"}
        for event in snapshot.events:
            if event["seq"] in checkpoints:
                continue
            if isinstance(event.get("surfaceOp"), dict):
                raise EngineeringConflictError("Replacement has no matching committed checkpoint.")
            if event["seq"] not in archived and not self._verified_control(event, archived_users):
                raise EngineeringConflictError("Unarchived native records require a separately verified contract.")
        event_ids = {record.event_id for record in records}
        events = [self.core.event(project_id, id) for id in sorted(event_ids)]
        if any(event.status != "active" for event in events):
            raise EngineeringConflictError("Sources are not active.")
        candidate = self.core.event(project_id, candidate_id)
        if candidate_id not in event_ids or candidate.phase != "sealed":
            raise EngineeringConflictError("Candidate must be an archived sealed event in this session.")
        # Include all original records of referenced events; mixed-session manual events are unsupported.
        all_records = list(self.session.scalars(select(EventRecord).where(
            EventRecord.project_id == project_id, EventRecord.event_id.in_(event_ids),
        )))
        if len(all_records) != len(records):
            raise EngineeringConflictError("Mixed-session event sources are unsupported.")
        receipts = list(self.session.scalars(select(TurnReceipt).where(
            TurnReceipt.project_id == project_id, TurnReceipt.session_id == scope.session_id,
        ).order_by(TurnReceipt.end_seq)))
        if not receipts or len(receipts) > 64 or any(item.status != "accepted" for item in receipts):
            raise EngineeringConflictError("Complete accepted turn receipts are required.")
        # Shape validation can normalize labels/dates. Source equality must use the untouched JSON.
        archive = original_input["archive"]
        actual_stream = self.core.repository.stream(project_id, scope.session_id)
        current = self.core.event(project_id, actual_stream.current_event_id) if actual_stream and actual_stream.current_event_id else None
        state = StreamResponse(project_id=project_id, session_id=scope.session_id,
            last_end_seq=actual_stream.last_end_seq if actual_stream else -1, current_event=current)
        def check_copies(copies, actual, model, key):
            left = sorted(copies, key=key)
            right = sorted((serialized(model, item) for item in actual), key=key)
            if not equal(left, right):
                raise EngineeringConflictError("Planning archive is missing or differs from current storage.")
        if not equal(archive["project"], serialized(ProjectResponse, project)) or not equal(
            archive["stream"], state.model_dump(mode="json")):
            raise EngineeringConflictError("Project or stream snapshot changed.")
        check_copies(archive["events"], events, EventResponse, lambda value: value["id"])
        check_copies(archive["records"], records, RecordResponse, lambda value: value["id"])
        check_copies(archive["receipts"], receipts, ReceiptResponse, lambda value: value["end_seq"])
        if (plan.trigger.project_id != project_id or plan.trigger.session_id != scope.session_id
            or plan.trigger.event_id not in {event.id for event in events if event.phase == "sealed"}):
            raise EngineeringConflictError("A matching sealed-event trigger is required.")
        observation = plan.observation
        if (observation.through_seq != len(raw) - 1 or len(set(observation.surface_nodes)) != len(observation.surface_nodes)
            or any(seq not in raw for seq in observation.surface_nodes)):
            raise EngineeringValidationError("Invalid native observation.")
        if (len({item.id for item in plan.required}) != len(plan.required)
            or sum(item.kind == "current_task" for item in plan.required) != 1
            or not any(item.kind == "project_constraint" for item in plan.required)):
            raise EngineeringValidationError("Required context declarations are incomplete.")
        for item in plan.required:
            data = raw.get(item.seq, {}).get("data", {})
            message = data.get("message", data) if isinstance(data, dict) else {}
            content = message.get("content", []) if isinstance(message, dict) else []
            text = "\n".join(block["text"] for block in content if isinstance(block, dict)
                             and block.get("type") == "text" and isinstance(block.get("text"), str)) if isinstance(content, list) else ""
            if not item.text.strip() or item.seq not in observation.surface_nodes or item.text not in text:
                raise EngineeringValidationError("Required context does not match a declared visible source.")
        return event_ids

    @staticmethod
    def _verified_control(event: dict, archived_users: set[str]) -> bool:
        if set(event) != {"type", "data", "seq", "time"}:
            return False
        data = event["data"]
        if event["type"] == "session/end-seed":
            return data == {}
        # An enqueued message outside a turn can be copied only if independently
        # archived verbatim as a user message. Pending/cancelled-only text stays out.
        return (event["type"] == "agent/inbox/spliced" and isinstance(data, dict)
                and set(data) <= {"target", "start", "removedCount", "inserted", "outcome"}
                and data.get("target") in ("next-turn", "next-step")
                and type(data.get("start")) is int and data["start"] >= 0
                and type(data.get("removedCount", 0)) is int and data.get("removedCount", 0) >= 0
                and data.get("outcome", "canceled") == "canceled"
                and isinstance(data.get("inserted"), list)
                and all(json_identity(message) in archived_users for message in data["inserted"]))

    def _verified_checkpoints(self, project_id: str, plan: PlanningInput, original_input: dict,
                              parents: list[str]) -> set[int]:
        if plan.checkpoint_mode is None:
            return set()
        identities = [str(receipt.operation_id) for receipt in plan.checkpoint_receipts]
        if sorted(identities) != parents:
            raise EngineeringConflictError("Each prior checkpoint requires its exact committed parent.")
        covered = set()
        snapshot = original_input["snapshot"]
        for receipt in plan.checkpoint_receipts:
            identity = str(receipt.operation_id)
            self._available(project_id, identity)
            parent = self.operation(project_id, identity)
            commit = self.repository.resolution(project_id, identity)
            seq = receipt.checkpoint_seq
            if (commit is None or commit.state != "committed" or commit.session_id != plan.scope.session_id or commit.observed_seq != seq
                or commit.evidence_sha256 != receipt.evidence_sha256
                or commit.observed_event_sha256 != receipt.checkpoint_event_sha256
                or seq >= len(snapshot["events"]) or seq in covered):
                raise EngineeringConflictError("Checkpoint receipt does not match a committed session operation.")
            frozen = self._verified_body(parent)["planning_input"]
            event = snapshot["events"][seq]
            data = event["data"]
            source = {"kind": "memoryhub-history-checkpoint", "version": 1, "project_id": project_id,
                      "session_id": plan.scope.session_id, "operation_id": identity, "event_id": parent.candidate_event_id,
                      "evidence_sha256": receipt.evidence_sha256, "base_input_sha256": receipt.base_input_sha256,
                      "candidate_sha256": receipt.candidate_sha256}
            if (frozen.get("checkpoint_mode") != "operation-v1"
                or not same_native_header(frozen["snapshot"]["session"], snapshot["session"])
                or not equal(frozen["snapshot"]["events"], snapshot["events"][:seq])
                or event["type"] != "user/message" or not isinstance(data, dict) or not equal(data.get("source"), source)
                or not isinstance(event.get("surfaceOp"), dict) or event["surfaceOp"].get("op") != "replace"
                or sha256(json_identity(event).encode("utf-8")).hexdigest() != receipt.checkpoint_event_sha256):
                raise EngineeringConflictError("Checkpoint record or original planning prefix changed.")
            covered.add(seq)
        return covered

    @staticmethod
    def _verified_body(row: ContextOperation) -> dict:
        if row.evidence_body is None:
            raise OperationEvidenceGone("Operation evidence was purged.")
        if sha256(row.evidence_body.encode("utf-8")).hexdigest() != row.evidence_sha256:
            raise EngineeringConflictError("Stored operation evidence differs from its frozen fingerprint.")
        return json.loads(row.evidence_body)

    def evidence(self, project_id, operation_id):
        # Serialize qualification + body under the same SQLite writer reservation as Delete.
        # This does not promise atomicity with delivery of an HTTP response after the transaction.
        with self.core.repository.write():
            row = self.operation(project_id, operation_id)
            self._available(project_id, operation_id)
            return {"operation_id": row.id, "hash_format": "python-json-v1", "evidence_sha256": row.evidence_sha256,
                    "evidence_only": True, "executable": False, "body": self._verified_body(row)}
