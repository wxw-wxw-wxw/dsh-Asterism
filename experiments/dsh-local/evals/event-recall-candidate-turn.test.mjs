import assert from 'node:assert/strict'
import test from 'node:test'
import { candidateTurnFollowup, unreadTurnCandidates, withCandidateAnswerCue } from './event-recall-candidate-turn.ts'

const project = 'project', event = 'event', session = 'source'
function turn(start, currentSession = session) {
  return ['turn/start', 'user/message', 'turn/end'].map((type, i) => ({
    project_id: project, event_id: event, dsh_session_id: currentSession, event_seq: start + i,
    raw_event: { seq: start + i, type, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'PRIVATE_BODY' }] } },
  }))
}

test('offers unread native turn positions, preferring following turns of the same event', () => {
  const scope = { session_id: session, end_seq: 5 }
  const records = [...turn(0), ...turn(3), ...turn(6), ...turn(9)]
  const candidates = unreadTurnCandidates(records, project, event, scope, ['source/7'])
  assert.deepEqual(candidates, [
    { session_id: session, start_seq: 9, end_seq: 11 }, { session_id: session, start_seq: 0, end_seq: 2 },
  ])
  assert.doesNotMatch(JSON.stringify(candidates), /PRIVATE_BODY/)
})

test('does not cross event or library boundaries or offer an incomplete turn', () => {
  const scope = { session_id: session, end_seq: 2 }
  assert.deepEqual(unreadTurnCandidates([...turn(0), ...turn(3).slice(0, 2)], project, event, scope, []), [])
  for (const fields of [{ project_id: 'foreign' }, { event_id: 'foreign' }, { event_seq: 99 }]) {
    const records = [...turn(0), ...turn(3)]
    Object.assign(records[3], fields)
    assert.deepEqual(unreadTurnCandidates(records, project, event, scope, []), [])
  }
})

test('offers verified metadata and drops it if the event revision changes during lookup', async t => {
  const source = { id: event, project_id: project, status: 'active', phase: 'sealed', updated_at: '1' }
  const workspace = process.cwd()
  let eventReads = 0, changed = false
  t.mock.method(globalThis, 'fetch', async value => {
    const url = new URL(value)
    if (url.pathname.endsWith('/records')) return Response.json([...turn(0), ...turn(3)])
    if (url.pathname.endsWith('/turns/source/5')) return Response.json({ project_id: project, event_id: event,
      session_id: session, start_seq: 3, end_seq: 5 })
    if (url.pathname.endsWith('/events/event')) return Response.json({ ...source, updated_at: ++eventReads > 1 && changed ? '2' : '1' })
    assert.equal(url.pathname, '/session-library-bindings/agent')
    return Response.json({ session_id: 'agent', library: { id: project }, workspace_root: workspace })
  })
  const initial = { data: { project_id: project, read_scope: { session_id: session, end_seq: 2 }, event_followup: {} } }
  const lookup = () => candidateTurnFollowup(initial, { event_id: event }, { origin: 'http://127.0.0.1:1', sessionId: 'agent',
    workspace, readPositions: [], signal: AbortSignal.timeout(1000) })
  const result = await lookup()
  assert.deepEqual(result.data.event_followup.candidates, [{ event_id: event, mode: 'source', session_id: session, end_seq: 5 }])
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY/)
  eventReads = 0; changed = true
  assert.equal(await lookup(), null)
})

test('a completed matching candidate asks about every part, without requiring the model to stop', () => {
  const candidate = { event_id: event, mode: 'source', session_id: session, end_seq: 5 }
  const data = { event_id: event, session_id: session, format: 'visible_source', text: 'original answer',
    read_scope: { kind: 'turn_source', session_id: session, end_seq: 5 }, at_end_of_range: true, next: null }
  const result = { status: 'ok', truncated: false, data }
  const cued = withCandidateAnswerCue(result, candidate, [candidate])
  assert.match(cued.data.answer_check, /If every part has evidence, answer now/)
  assert.match(cued.data.answer_check, /If a part is still missing, look up only that part/)
  assert.equal(cued.data.text, data.text)
  for (const other of [
    { ...result, status: 'empty' }, { ...result, truncated: true },
    { ...result, data: { ...data, event_id: 'other' } }, { ...result, data: { ...data, text: '' } },
    { ...result, data: { ...data, read_scope: { ...data.read_scope, end_seq: 8 } } },
    { ...result, data: { ...data, next: {} } },
  ]) assert.equal(withCandidateAnswerCue(other, candidate, [candidate]), other)
  assert.equal(withCandidateAnswerCue(result, candidate, []), result)
  assert.equal(withCandidateAnswerCue(result, { ...candidate, end_seq: 8 }, [candidate]), result)
})
