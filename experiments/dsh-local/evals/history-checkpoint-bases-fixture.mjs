import { randomUUID } from 'node:crypto'
import { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { checkpointFixture, applySyntheticCheckpoint } from './history-checkpoints-fixture.mjs'
import { summary } from './history-exit-fixture.mjs'

/** Append a whole new topic to a detached synthetic log; keep old source records untouched. */
export function advanceSyntheticRound(input) {
  const next = structuredClone(input), events = next.snapshot.events
  if (events.at(-1)?.type !== 'session/end-seed') events.push({
    type: 'session/end-seed', seq: events.length, time: Date.now(), data: {},
  })
  const replay = Session.create(next.snapshot.session.id, events, next.snapshot.session, 0)
  if (replay.seq !== events.length) throw new Error('Unexpected synthetic replay boundary')
  const turn = Math.max(...events.filter(event => event.type === 'turn/start').map(event => event.data.turn)) + 1
  const text = 'NEW_CURRENT_TASK: implement the next independent requirement'
  const added = []
  const append = (type, data, options) => {
    const event = options === undefined ? replay.append(type, data) : replay.append(type, data, options)
    added.push(structuredClone(event))
    return event
  }
  append('turn/start', { turn })
  append('step/start', { turn, step: 1 })
  const question = append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
  append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Synthetic new topic accepted' }] }) }, { surfaceOp: 'append' })
  append('step/end', { turn, step: 1 })
  append('turn/end', { turn, reason: { kind: 'completed' } })
  events.push(...added)
  const previous = next.archive.events.find(event => event.id === next.archive.stream.current_event.id)
  const stamp = new Date().toISOString()
  previous.phase = 'sealed'
  previous.summary = structuredClone(summary)
  previous.updated_at = stamp
  const current = { id: randomUUID(), project_id: next.scope.project_id, title: 'New synthetic requirement',
    event_type: 'work', phase: 'open', status: 'active', summary: null, updated_at: stamp }
  next.archive.events.push(current)
  next.archive.receipts.push({ project_id: next.scope.project_id, session_id: next.scope.session_id,
    start_seq: added[0].seq, end_seq: added.at(-1).seq, status: 'accepted', event_id: current.id, sealed_event_id: previous.id })
  next.archive.records.push(...added.map(raw => ({ project_id: next.scope.project_id, event_id: current.id,
    dsh_session_id: next.scope.session_id, event_seq: raw.seq, source_header: structuredClone(next.snapshot.session), raw_event: raw })))
  next.archive.stream.current_event = current
  next.archive.stream.last_end_seq = added.at(-1).seq
  next.trigger.event_id = previous.id
  next.required = next.required.map(item => item.kind === 'current_task' ? { ...item, seq: question.seq, text } : item)
  next.observation = { ...next.observation, through_seq: replay.seq - 1,
    surface_nodes: [...replay.surface.nodes], content_generation: replay.surface.contentGeneration }
  return next
}

export async function planningBasisFixture(options = {}) {
  const fixture = await checkpointFixture(options)
  try {
    const first = applySyntheticCheckpoint(fixture.input)
    const planningBases = { [first.previous_preview.input_sha256]: first.planning_base }
    return { ...fixture, first, planningBases, advanced: advanceSyntheticRound(first.input) }
  } catch (error) { await fixture.dispose(); throw error }
}
