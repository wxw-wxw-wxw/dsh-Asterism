import assert from 'node:assert/strict'
import test from 'node:test'
import { withReadProgress } from './event-recall-read-progress.ts'

const scope = { project_id: 'library', event_id: 'event', read_scope: { kind: 'turn_source' } }
const source = (seq, offset, text) => ({ format: 'visible_source', session_id: 'session', event_seq: seq, text_offset: offset, text })
const result = (page, fields = {}) => ({ status: 'ok', data: { ...scope, ...page, ...fields } })
const tool = value => ({ role: 'tool', content: [{ type: 'text', text: JSON.stringify(value) }] })

test('marks exact code-point spans from prior input and the new page, preserving scope and continuation', () => {
  const next = { event_id: 'event', session_id: 'session', end_seq: 2, record_offset: 1, text_offset: 5 }
  const current = result(source(1, 4, '尾'), { next, event_followup: { entry: true } })
  const earlier = tool(result(source(1, 0, '甲😀乙')))
  const foreign = tool(result(source(99, 0, 'foreign'), { project_id: 'foreign' }))
  const mixed = withReadProgress(current, [earlier, foreign])
  assert.deepEqual(mixed.data.read_progress.shown, [{ session_id: 'session', event_seq: 1, spans: [[0, 3], [4, 5]] }])
  assert.deepEqual(mixed.data.next, next)
  assert.equal(mixed.data.read_scope, current.data.read_scope)
  assert.equal(mixed.data.text, '尾')
  assert.deepEqual(mixed.data.event_followup, { entry: true })
  assert.match(mixed.data.read_progress.note, /copy all fields of data.next/)
  assert.doesNotMatch(JSON.stringify(mixed.data.read_progress), /甲|foreign/)
})

test('merges adjacent ranges and does not infer that other scope is exhausted', () => {
  const current = result(source(1, 2, '后'), { next: null })
  const updated = withReadProgress(current, [tool(result(source(1, 0, '前半')))])
  assert.deepEqual(updated.data.read_progress.shown[0].spans, [[0, 3]])
  assert.match(updated.data.read_progress.note, /This scope has no next page/)
  assert.match(updated.data.read_progress.note, /specific detail is still missing/)
})

test('does not add progress to errors, summaries, or payloads too large for the existing tool limit', () => {
  for (const value of [{ status: 'scope_denied' }, result({ format: 'summary_json' }), result(source(1, 0, 'x'.repeat(16080)))]) {
    assert.equal(withReadProgress(value, []), value)
  }
})
