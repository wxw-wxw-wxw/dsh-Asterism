import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { inSession, operationClient } from './client.mjs'
import { eventPayloadHash, operationHash, verifyInMaintenance } from './index.mjs'

export function currentWriter(ctx, agent, { rootPath, sessionId, signal }) {
  return !signal.aborted && agent.id === sessionId && ctx.agents.get(sessionId) === agent
    && agent.session.header.id === sessionId && agent.session.header.origin !== 'subagent'
    && canonicalWorkspace(agent.session.header.cwd) === canonicalWorkspace(rootPath)
    && canonicalWorkspace(ctx.workingDirectory.get(agent.session)) === canonicalWorkspace(rootPath)
    && agent.confirmSessionWriter?.() === true
}

/** A lost response is resolved by reading the exact receipt and gate, never by repeating append. */
export async function resolvePause(client, options, state, body, current) {
  const id = options.operationId
  try { await (state === 'committed' ? client.commit(id, body) : client.abort(id, body)) }
  catch { /* A failed response is not evidence of rollback. */ }
  const receipt = await client.resolution(id)
  const { proof: _proof, ...fields } = body
  return inSession(receipt, options) && receipt.operation_id === id && receipt.state === state
    && Object.entries(fields).every(([key, value]) => receipt[key] === value)
    && await client.gate() === null && current()
}

export async function reconcileApplied(ctx, agent, options, client) {
  const current = () => currentWriter(ctx, agent, options)
  if (!current()) return 'live_writer_unavailable'
  const report = await verifyInMaintenance(ctx, agent, options)
  if (report.status !== 'barrier_and_record_match') return report.reason
  if (!current()) return 'live_writer_unavailable'
  const intent = await client.intent(options.operationId)
  const observed = agent.session.eventAt(report.observed_seq)
  const matchingSurface = () => {
    if (!current() || !Array.isArray(observed?.sourceEventSeqs)
      || agent.session.eventAt(report.observed_seq) !== observed) return false
    const nodes = new Set(agent.session.surface.nodes)
    return nodes.has(report.observed_seq) && observed.sourceEventSeqs.every(seq => !nodes.has(seq))
  }
  if (!inSession(intent, options) || intent.operation_id !== options.operationId || intent.state !== 'applying'
    || !matchingSurface() || operationHash(observed) !== report.observed_event_sha256
    || eventPayloadHash(observed) !== intent.expected_payload_sha256) return 'live_record_or_intent_changed'
  const resolved = await resolvePause(client, options, 'committed', {
    evidence_sha256: intent.evidence_sha256,
    observed_seq: report.observed_seq,
    observed_payload_sha256: intent.expected_payload_sha256,
    observed_event_sha256: report.observed_event_sha256,
  }, matchingSurface)
  return resolved ? null : 'terminal_receipt_or_gate_unconfirmed'
}

/** At startup the native gate is already held. An absent disk marker never authorizes an abort. */
export async function recoverPausedOperation(ctx, agent, options) {
  const current = () => currentWriter(ctx, agent, options)
  const client = operationClient(options), id = options.operationId
  if (!current()) return 'live_writer_unavailable'
  try {
    await client.reserveRecovery(id)
    const intent = await client.intent(id)
    if (intent !== null) return await reconcileApplied(ctx, agent, options, client)
    const audit = await client.audit(id)
    if (!inSession(audit, options) || audit.id !== id || !current()) return 'audit_or_writer_unavailable'
    const resolved = await resolvePause(client, options, 'aborted', {
      evidence_sha256: audit.evidence_sha256, proof: 'no_application_intent',
    }, current)
    return resolved ? null : 'terminal_receipt_or_gate_unconfirmed'
  } catch { return 'recovery_reservation_or_read_unavailable' }
}
