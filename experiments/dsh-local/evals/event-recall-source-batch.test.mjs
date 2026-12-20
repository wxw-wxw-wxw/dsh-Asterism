import assert from 'node:assert/strict'
import test from 'node:test'
import { eventSourceBatch } from '../plugins/memory-tools/src/event-source-batch.ts'

const scope = { project_id: 'library', event_id: 'event', read_scope: { kind: 'event_source' } }
const args = { event_id: scope.event_id, mode: 'source' }
const cursor = record_offset => ({ ...args, record_offset })
const source = (seq, next, extra = {}) => ({ status: 'ok', truncated: false, notice: 'Historical evidence', data: {
  ...scope, format: 'visible_source', session_id: 'session', event_seq: seq, text: `source ${seq}`, next, ...extra,
} })
const signal = new AbortController().signal

test('first event read includes three visible originals and preserves a real continuation', async () => {
  const first = source(1, cursor(2))
  const pages = new Map([[2, { status: 'empty', data: { ...scope, next: cursor(3) } }],
    [3, source(4, cursor(5))], [5, source(7, cursor(8))]])
  const observed = []
  const result = await eventSourceBatch(args, first, async next => {
    observed.push(next.record_offset)
    return pages.get(next.record_offset)
  }, signal)
  assert.deepEqual(observed, [2, 3, 5])
  assert.deepEqual(result.data.records.map(record => [record.session_id, record.event_seq]), [['session', 1], ['session', 4], ['session', 7]])
  assert.deepEqual(result.data.next, cursor(8))
})

test('a clue miss can browse only the already authorized event and labels unmatched clues', async () => {
  const first = { status: 'empty', data: { ...scope, reason_code: 'no_matching_turn' } }
  const heard = []
  const result = await eventSourceBatch({ ...args, query: 'loose wording' }, first, async next => {
    heard.push(next)
    return next.record_offset === 0 ? source(1, cursor(2)) : source(4, null)
  }, signal)
  assert.deepEqual(heard, [cursor(0), cursor(2)])
  assert.equal(result.data.clue_matched, false)
  assert.deepEqual(result.data.records.map(record => record.event_seq), [1, 4])
  assert.equal(result.data.at_end_of_range, true)
})

test('a cited turn retains its scope and a mid-read release discards collected text', async () => {
  const first = source(1, cursor(2))
  assert.equal(await eventSourceBatch({ ...args, session_id: 'session', end_seq: 2 }, first, assert.fail, signal), first)
  const gone = { status: 'not_found', data: null }
  assert.equal(await eventSourceBatch(args, first, async () => gone, signal), gone)
  const released = { status: 'not_active', data: null }
  assert.equal(await eventSourceBatch(args, first, async () => released, signal), released)
  const foreign = await eventSourceBatch(args, first, async () => source(4, null, { project_id: 'foreign' }), signal)
  assert.equal(foreign.status, 'scope_denied')
  assert.equal(foreign.data, null)
})

test('keeps a literal anchor first, deduplicates it in the event scan and obeys the byte budget', async () => {
  const anchor = source(4, null, { read_scope: { kind: 'turn_source' } })
  const pages = new Map([[0, source(1, cursor(2))], [2, source(4, cursor(5))], [5, source(7, null)]])
  const batch = await eventSourceBatch({ ...args, query: 'literal clue' }, anchor, async next => pages.get(next.record_offset), signal)
  assert.deepEqual(batch.data.records.map(record => record.event_seq), [4, 1, 7])
  const initial = source(1, cursor(2), { text: '甲'.repeat(2700) })
  const oversized = await eventSourceBatch(args, initial, async () => source(4, null, { text: '乙'.repeat(3000) }), signal)
  assert.equal(oversized, initial)
})

test('a clue excerpt starting inside a record keeps its original range and cursor', async () => {
  const anchor = source(4, cursor(5), { read_scope: { kind: 'turn_source' }, text_offset: 30, total_chars: 80 })
  assert.equal(await eventSourceBatch({ ...args, query: 'literal clue' }, anchor, assert.fail, signal), anchor)
})
