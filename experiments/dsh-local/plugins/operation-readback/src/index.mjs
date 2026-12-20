import { createHash } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { projectUrl } from '../../turn-capture/src/index.ts'
import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { backendReader } from '../../history-preview/src/source.mjs'
import { identity, normalizeSessionHeader, OPERATION_CHECKPOINT_SOURCE } from '../../../evals/history-exit.mjs'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
const maxEvents = 4096 + 64
const maxDiskBytes = 8 * 1024 * 1024
export const SOURCE_KIND = OPERATION_CHECKPOINT_SOURCE
export const PAYLOAD_HASH_FORMAT = 'dsh-event-payload-v1'
export const operationHash = value => createHash('sha256').update(identity(value)).digest('hex')
const same = (left, right) => identity(left) === identity(right)

export function eventPayloadHash({ seq: _seq, time: _time, ...payload }) { return operationHash(payload) }

function belongs(value, scope) {
  return value?.project_id === scope.project_id && value?.session_id === scope.session_id
}

async function storedLog(persistence, sessionId, expectedHeader, signal) {
  const id = SessionId(sessionId), options = { signal }
  const before = await persistence.stat(id, options)
  if (!before || before.formatStatus !== 'current' || before.location?.kind !== 'jsonl'
    || typeof before.revision !== 'string' || typeof before.location.path !== 'string'
    || !Number.isSafeInteger(before.sizeBytes) || before.sizeBytes > maxDiskBytes
    || !same(normalizeSessionHeader(before.header), normalizeSessionHeader(expectedHeader))) throw new Error('Log unavailable, unbound or too large')
  const handle = await persistence.open(id, 'read', options)
  let events, header, inheritedEventCount
  try {
    if (handle.access !== 'read' || handle.id !== id || !same(handle.header, before.header)) throw new Error('Invalid read handle')
    header = handle.header
    inheritedEventCount = handle.inheritedEventCount
    const read = await handle.read(0, maxEvents + 1, options)
    events = read.events
  } finally { await handle.close() }
  const after = await persistence.stat(id, options)
  if (after?.revision !== before.revision || after?.location?.path !== before.location.path
    || !Array.isArray(events) || events.length > maxEvents || events.some((event, index) => event.seq !== index)
    || Buffer.byteLength(identity(events)) > maxDiskBytes) throw new Error('Unstable or oversized log')
  signal.throwIfAborted()
  return { header, inheritedEventCount, events, revision: before.revision, path: before.location.path }
}

/** Observe one unresolved operation. No result authorizes resume, append or a durability claim. */
export function inspectOperation(persistence, options) {
  return inspectWithBarrier(persistence, options)
}

async function inspectWithBarrier(persistence, { backendUrl, projectId, sessionId, operationId, signal }, barrier) {
  if (!uuid.test(projectId) || !uuid.test(operationId) || typeof sessionId !== 'string'
    || !sessionId.length || Array.from(sessionId).length > 255) throw new Error('Explicit project, session and operation IDs are required')
  const scope = { project_id: projectId, session_id: sessionId, operation_id: operationId }
  const result = (status, reason, observation = {}) => ({ ...scope, status, reason, pause_required: true, ...observation })
  const target = projectUrl(backendUrl, projectId)
  const gateUrl = new URL(`${target.pathname}/operations/request-gate`, target)
  gateUrl.searchParams.set('session_id', sessionId)
  const auditUrl = new URL(`${target.pathname}/operations/${operationId}`, target)
  const evidenceUrl = new URL(`${auditUrl.pathname}/evidence`, target)
  const intentUrl = new URL(`${auditUrl.pathname}/application-intent`, target)
  const get = backendReader(signal, 1100000)
  const gate = async () => {
    const row = await get(gateUrl)
    return belongs(row, scope) && belongs(row.pause, scope) && row.pause.operation_id === operationId
      && row.pause.reason_code === 'replacement_unresolved'
  }
  let audit, input, project, intent
  try {
    if (!await gate()) return result('inconclusive', 'pause_scope_mismatch')
    project = await get(target)
    audit = await get(auditUrl)
    if (project?.id !== projectId || !belongs(audit, scope) || audit.id !== operationId
      || !digest.test(audit.evidence_sha256)) return result('inconclusive', 'operation_scope_mismatch')
    const evidence = await get(evidenceUrl)
    input = evidence?.body?.planning_input
    if (evidence?.operation_id !== operationId || evidence.evidence_sha256 !== audit.evidence_sha256
      || evidence.hash_format !== 'python-json-v1' || evidence.evidence_only !== true
      || evidence.body.operation_id !== operationId || evidence.body.candidate_event_id !== audit.candidate_event_id
      || !belongs(input?.scope, scope) || input?.snapshot?.session?.id !== sessionId
      || input.snapshot.inheritedEventCount !== 0 || !Array.isArray(input.snapshot.events)
      || canonicalWorkspace(input.scope.root_path) !== canonicalWorkspace(project.root_path)
      || canonicalWorkspace(input.snapshot.session.cwd) !== canonicalWorkspace(project.root_path)) {
      return result('inconclusive', 'evidence_scope_mismatch')
    }
    intent = await get(intentUrl)
    if (intent !== null && (!belongs(intent, scope) || intent.operation_id !== operationId || intent.state !== 'applying'
      || intent.evidence_sha256 !== audit.evidence_sha256 || intent.expected_seq !== input.snapshot.events.length
      || intent.payload_hash_format !== PAYLOAD_HASH_FORMAT || !digest.test(intent.expected_payload_sha256))) {
      return result('inconclusive', 'application_intent_invalid')
    }
  } catch { return result('inconclusive', 'basis_or_intent_unavailable') }

  if (barrier) {
    if (intent === null) return result('inconclusive', 'application_intent_missing')
    try { await barrier() }
    catch { return result('inconclusive', 'native_barrier_unconfirmed') }
  }

  let log
  try { log = await storedLog(persistence, sessionId, input.snapshot.session, signal) }
  catch { return result('inconclusive', 'native_log_unavailable_or_unstable') }
  if (log.inheritedEventCount !== 0 || !same(normalizeSessionHeader(log.header), normalizeSessionHeader(input.snapshot.session))
    || log.events.length < input.snapshot.events.length
    || !input.snapshot.events.every((event, index) => same(event, log.events[index]))) {
    return result('inconclusive', 'frozen_prefix_mismatch')
  }
  const markers = log.events.filter(event => [event.data?.source, event.data?.message?.source]
    .some(source => source?.operation_id === operationId))
  let observed
  if (markers.length === 0) observed = result('record_not_observed', 'no_record_in_observed_log')
  else if (markers.length > 1) observed = result('inconclusive', 'duplicate_operation_id')
  else {
    const [event] = markers, source = event.data?.source
    if (event.seq !== input.snapshot.events.length || event.type !== 'user/message'
      || event.surfaceOp?.op !== 'replace' || !belongs(source, scope) || source.operation_id !== operationId
      || source.kind !== SOURCE_KIND || source.version !== 1 || source.event_id !== audit.candidate_event_id
      || source.evidence_sha256 !== audit.evidence_sha256) {
      observed = result('inconclusive', 'native_record_identity_mismatch')
    } else if (intent === null) {
      observed = result('record_observed_unverified', 'application_intent_missing', { observed_seq: event.seq })
    } else if (intent.expected_payload_sha256 !== eventPayloadHash(event)) {
      observed = result('inconclusive', 'record_does_not_match_intent')
    } else {
      observed = result('record_matches_intent', 'visible_record_matches_saved_intent',
        { observed_seq: event.seq, observed_event_sha256: operationHash(event) })
    }
  }
  // Recheck current eligibility after disk I/O. Source withdrawal never turns an old observation into a usable result.
  try {
    if (!await gate() || !same(intent, await get(intentUrl))) return result('inconclusive', 'pause_or_intent_changed')
    const current = await get(evidenceUrl)
    if (current?.operation_id !== operationId || current.evidence_sha256 !== audit.evidence_sha256) {
      return result('inconclusive', 'evidence_changed')
    }
    const latest = await persistence.stat(SessionId(sessionId), { signal })
    if (latest?.revision !== log.revision || latest?.location?.path !== log.path) {
      return result('inconclusive', 'native_log_unavailable_or_unstable')
    }
  } catch { return result('inconclusive', 'basis_or_intent_unavailable') }
  return observed
}

/** Explicit, single-attempt verification under one active maintenance window. Keeps the gate in all cases. */
export async function verifyOperationBarrier(ctx, agent, options) {
  try {
    return await agent.runMaintenance(nativeSignal => verifyInMaintenance(ctx, agent, {
      ...options, signal: AbortSignal.any([nativeSignal, ...(options.signal ? [options.signal] : [])]),
    }))
  } catch { return unavailable(options, 'maintenance_unavailable') }
}

function unavailable({ projectId, sessionId, operationId }, reason) {
  return { project_id: projectId, session_id: sessionId, operation_id: operationId,
    status: 'inconclusive', reason, pause_required: true }
}

/** The caller owns the maintenance window. The native writer proof enforces it. */
export async function verifyInMaintenance(ctx, agent, options) {
  const { sessionId, signal } = options
  if (agent?.id !== sessionId) return unavailable(options, 'live_agent_scope_mismatch')
  const persistence = ctx.get('sessionPersistence')
  const current = () => !signal.aborted && typeof persistence?.identity === 'symbol'
    && ctx.get('sessionPersistence')?.identity === persistence.identity && ctx.agents.get(sessionId) === agent
    && agent.requestsPaused === true && agent.requestPauseReasons.includes('replacement_unresolved')
    && agent.confirmSessionWriter?.() === true
  if (!current()) return unavailable(options, 'live_writer_or_pause_unavailable')
  const report = await inspectWithBarrier(persistence, options, async () => {
    if (!current() || await ctx.sessions.flush(agent.session) !== true || !current()) {
      throw new Error('Writer binding or barrier changed')
    }
  })
  if (!current()) return unavailable(options, 'live_writer_or_pause_unavailable')
  if (report.status !== 'record_matches_intent') return report
  return { ...report, status: 'barrier_and_record_match', reason: 'confirmed_barrier_and_matching_disk_record' }
}
