import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { identity, MAX_CHECKPOINT_RECEIPTS } from '../../../evals/history-exit.mjs'
import { eventPayloadHash, operationHash, PAYLOAD_HASH_FORMAT, SOURCE_KIND } from '../../operation-readback/src/index.mjs'
import { inSession, operationClient, pauseReason } from '../../operation-readback/src/client.mjs'
import { currentWriter, reconcileApplied, resolvePause } from '../../operation-readback/src/reconcile.mjs'

/** Execute one fresh candidate inside the scheduler's existing maintenance window. */
export async function executeHistoryExit(ctx, config, agent, source, report, signal, stillScheduled) {
  const options = { ...config, sessionId: agent.id, operationId: randomUUID(), signal,
    rootPath: source.input.scope.root_path }
  const current = () => currentWriter(ctx, agent, options)
  const id = options.operationId, client = operationClient(options), candidate = report.candidate
  const gate = ctx.get('memoryhubHistoryRecovery')
  if (source.parents.length >= MAX_CHECKPOINT_RECEIPTS) return { state: 'not_applied', reason: 'checkpoint_limit' }
  if (gate?.projectId !== config.projectId || gate.backendUrl !== config.backendUrl
    || !current() || !stillScheduled() || agent.requestsPaused || agent.inbox.hasPending
    || await client.gate() !== null) return { state: 'not_applied' }
  const request = { operation_id: id, candidate_event_id: candidate.event_id,
    planning_input: source.input, parent_operation_ids: [...source.parents].sort() }
  try { await client.prepare(request) }
  catch { /* If delivery was uncertain, only an exact evidence read permits progress. */ }
  const evidence = await client.evidence(id)
  if (evidence.operation_id !== id || !/^[a-f0-9]{64}$/.test(evidence.evidence_sha256)
    || identity(evidence.body) !== identity(request)) return { state: 'not_applied' }
  await source.validate()
  if (!current() || !stillScheduled() || agent.requestsPaused || agent.inbox.hasPending) return { state: 'not_applied' }
  const hold = agent.pauseRequests(pauseReason)
  let attemptedAppend = false
  let reason = 'apply_unconfirmed'
  try {
    await client.pause(id)
    if ((await client.gate())?.operation_id !== id || !agent.requestsPaused) throw new Error('Pause was not confirmed')
    const data = createUserMessage({ source: {
      kind: SOURCE_KIND, version: 1, project_id: config.projectId, session_id: agent.id, operation_id: id,
      event_id: candidate.event_id, evidence_sha256: evidence.evidence_sha256,
      base_input_sha256: report.input_sha256, candidate_sha256: operationHash(candidate),
    }, content: [{ type: 'text', text: candidate.replacement_text }] })
    const replacement = { surfaceOp: { op: 'replace', startSeq: candidate.start_seq, endSeq: candidate.end_seq },
      sourceEventSeqs: candidate.surface_nodes }
    const intent = { evidence_sha256: evidence.evidence_sha256, expected_seq: source.input.snapshot.events.length,
      expected_payload_sha256: eventPayloadHash({ type: 'user/message', data, ...replacement }), payload_hash_format: PAYLOAD_HASH_FORMAT }
    await client.applying(id, intent)
    const saved = await client.intent(id)
    if (!inSession(saved, options) || saved.operation_id !== id || saved.state !== 'applying'
      || !Object.entries(intent).every(([key, value]) => saved[key] === value)
      || (await client.gate())?.operation_id !== id) throw new Error('Intent was not confirmed')
    await source.validate()
    // No asynchronous work between the final live observation and the single append.
    source.assertCurrent()
    if (!current() || !stillScheduled() || agent.inbox.hasPending || !agent.requestsPaused) {
      throw new Error('Live apply conditions changed')
    }
    attemptedAppend = true
    try { agent.session.append('user/message', data, replacement) }
    catch { /* A listener can throw after append changed the live history. Reconcile the same ID. */ }
    reason = await reconcileApplied(ctx, agent, options, client)
    if (reason === null) {
      hold.release()
      return { state: 'committed', operationId: id }
    }
  } catch {
    if (!attemptedAppend) {
      // Cancellation of the scheduling attempt may race with a PUT. Use a separate
      // bounded signal to resolve only the operation that this adapter never appended.
      const cleanup = { ...options, signal: AbortSignal.timeout(3000) }
      try {
        const aborted = await resolvePause(operationClient(cleanup), cleanup, 'aborted', {
          evidence_sha256: evidence.evidence_sha256, proof: 'append_not_invoked',
        }, () => currentWriter(ctx, agent, cleanup))
        if (aborted) {
          hold.release()
          return { state: 'aborted', operationId: id }
        }
      } catch { /* The native capability remains held until reconciliation. */ }
    }
  }
  return { state: 'reconciliation_required', operationId: id, reason }
}
