import assert from 'node:assert/strict'
import test from 'node:test'
import { exactTurnRead, withTurnFollowup } from './event-recall-turn-followup.ts'

const scope = { event_id: 'current-event', session_id: 'source-session', end_seq: 8 }
const end = { status: 'ok', truncated: false, data: {
  event_id: scope.event_id, format: 'visible_source', read_scope: { kind: 'turn_source', end_seq: 8 },
  text: 'original text', at_end_of_range: true, next: null,
} }

test('adds a separate event request and retains the original scope and cursor', () => {
  const response = withTurnFollowup(end, scope.event_id)
  assert.deepEqual(response.data.event_followup.request, { event_id: scope.event_id, mode: 'source' })
  assert.equal(response.data.next, null)
  assert.equal(response.data.read_scope, end.data.read_scope)
  assert.equal(response.data.text, end.data.text)
  assert.ok(!('event_followup' in end.data))
})

test('a terminal empty turn result can give the same event request', () => {
  const empty = { ...end, status: 'empty', data: { ...end.data, format: undefined, reason_code: 'end_of_requested_scope' } }
  assert.ok(withTurnFollowup(empty, scope.event_id).data.event_followup)
})

test('prioritizes a literal clue for a missing detail without changing tool arguments or turn scope', () => {
  const regular = withTurnFollowup(end, scope.event_id)
  const targeted = withTurnFollowup(end, scope.event_id, false, true)
  assert.deepEqual(targeted.data.event_followup.request, regular.data.event_followup.request)
  assert.match(targeted.data.event_followup.note, /first call memory_read.*query set to a short literal clue/)
  assert.match(targeted.data.event_followup.note, /without query only if the targeted lookup/)
  assert.equal(withTurnFollowup(end, scope.event_id, true, true), end)
})

test('passes through unfinished, explicit scope, other event, no-match, denied and already event-level replies', () => {
  assert.equal(withTurnFollowup(end, scope.event_id, true), end)
  assert.equal(withTurnFollowup(end, 'other-event'), end)
  for (const reply of [
    { ...end, truncated: true },
    { ...end, data: { ...end.data, at_end_of_range: false, next: { record_offset: 3 } } },
    { ...end, data: { ...end.data, read_scope: { kind: 'event_source' } } },
    { ...end, status: 'empty', data: { ...end.data, reason_code: 'no_matching_source_in_turn' } },
    { ...end, status: 'scope_denied' },
  ]) assert.equal(withTurnFollowup(reply, scope.event_id), reply)
})

test('keeps the existing tool-response size contract', () => {
  const nearLimit = { ...end, data: { ...end.data, text: 'x'.repeat(16190) } }
  assert.equal(withTurnFollowup(nearLimit, scope.event_id), nearLimit)
})

test('the explicit-scope check permits paging only in the selected turn', () => {
  assert.ok(exactTurnRead(scope, 'memory_read', { ...scope, mode: 'source', record_offset: 2 }))
  assert.ok(!exactTurnRead(scope, 'memory_read', { event_id: scope.event_id, mode: 'source' }))
  assert.ok(!exactTurnRead(scope, 'memory_read', { ...scope, end_seq: 11 }))
  assert.ok(!exactTurnRead(scope, 'memory_read', { ...scope, mode: 'summary' }))
  assert.ok(!exactTurnRead(scope, 'memory_search', { query: 'same event' }))
})
