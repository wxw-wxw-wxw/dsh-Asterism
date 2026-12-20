import { createHash, randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { CHECKPOINT_SOURCE, identity, preflightHistoryExit } from './history-exit.mjs'
import { segmentFixture } from './history-exit-segments-fixture.mjs'

export const checkpointHash = value => createHash('sha256').update(identity(value)).digest('hex')

export async function checkpointFixture({ longPrefix = true, ...options } = {}) {
  return segmentFixture({ ...options,
    ...(longPrefix ? { firstQuestionText: 'SYNTHETIC_OLD_QUESTION: context to archive. '.repeat(200) } : {}) })
}

/** Test-only application to a detached synthetic replay; not a real Agent/Host execution API. */
export function applySyntheticCheckpoint(input, operationId = randomUUID(), options = {}) {
  const base = structuredClone(input)
  base.checkpoint_receipts = base.checkpoint_receipts ?? []
  // Supply the standard replay boundary explicitly so every event in this virtual log is observable.
  // Session.create otherwise appends this marker privately; no deprecated synchronous reads are used.
  if (base.snapshot.events.at(-1)?.type !== 'session/end-seed') base.snapshot.events.push({
    type: 'session/end-seed', seq: base.snapshot.events.length, time: Date.now(), data: {},
  })
  const replay = Session.create(base.snapshot.session.id, base.snapshot.events, base.snapshot.session, 0)
  if (replay.seq !== base.snapshot.events.length) throw new Error('Unexpected synthetic replay boundary')
  base.observation = { ...base.observation, through_seq: replay.seq - 1,
    surface_nodes: [...replay.surface.nodes], content_generation: replay.surface.contentGeneration }
  const preview = preflightHistoryExit(base, options), candidate = preview.candidate
  if (base.selection_mode !== 'preserve_injections' || preview.status !== 'candidate_preview' || !candidate) {
    throw new Error('Synthetic checkpoint requires an eligible fragment preview')
  }
  const candidateHash = checkpointHash(candidate)
  const event = replay.append('user/message', createUserMessage({ source: {
    kind: CHECKPOINT_SOURCE, version: 1, operation_id: operationId, project_id: base.scope.project_id,
    session_id: base.scope.session_id, event_id: candidate.event_id,
    base_input_sha256: preview.input_sha256, candidate_sha256: candidateHash,
  }, content: [{ type: 'text', text: candidate.replacement_text }] }), {
    surfaceOp: { op: 'replace', startSeq: candidate.start_seq, endSeq: candidate.end_seq },
    sourceEventSeqs: candidate.surface_nodes,
  })
  const receipt = { version: 1, operation_id: operationId, checkpoint_seq: event.seq,
    base_input_sha256: preview.input_sha256, candidate_sha256: candidateHash,
    checkpoint_event_sha256: checkpointHash(event) }
  const next = { ...base, snapshot: { ...base.snapshot, events: [...base.snapshot.events, structuredClone(event)] },
    observation: { ...base.observation, through_seq: event.seq, surface_nodes: [...replay.surface.nodes],
      content_generation: replay.surface.contentGeneration }, checkpoint_receipts: [...base.checkpoint_receipts, receipt] }
  return { input: next, planning_base: structuredClone(base), previous_preview: preview,
    event: structuredClone(event), receipt: structuredClone(receipt) }
}
