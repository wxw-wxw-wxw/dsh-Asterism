import assert from 'node:assert/strict'
import test from 'node:test'
import { deduplicateOriginals, visibleOriginals } from './event-recall-source-dedup.ts'

const snapshot = { eventId: 'event', projectId: 'library', revision: '2026-12-09T10:00:00Z' }
const excerpt = { format: 'visible_source', session_id: 'source', event_seq: 1, text_offset: 0,
  text: '原文'.repeat(700), total_chars: 2200, role: 'human' }
const data = { project_id: 'library', event_id: 'event', next: { text_offset: 1400 }, at_end_of_range: false,
  read_scope: { kind: 'turn_source' } }
const single = { status: 'ok', truncated: true, data: { ...data, ...excerpt } }
const asTool = value => ({ role: 'tool', toolCallId: 'first', content: [{ type: 'text', text: JSON.stringify(value) }] })
const revisions = new Map([['first', snapshot]])

test('only replaces a repeated exact fragment in the current model input, retaining the cursor', () => {
  const seen = visibleOriginals([asTool(single)], revisions)
  const result = deduplicateOriginals(single, snapshot, seen)
  assert.equal(result.records, 1)
  assert.equal(result.characters, 1400)
  assert.ok(result.savedBytes > 4000)
  assert.equal(result.value.data.format, 'visible_source_reference')
  assert.equal(result.value.data.event_seq, 1)
  assert.deepEqual(result.value.data.next, data.next)
  assert.equal(result.value.truncated, true)
  assert.doesNotMatch(JSON.stringify(result.value), /原文/)
  assert.equal(deduplicateOriginals(single, snapshot, visibleOriginals([], revisions)).value, single)
  assert.equal(deduplicateOriginals(single, snapshot, visibleOriginals([asTool(result.value)], revisions)).value, single)
})

test('leaves another revision, project, offset or original text intact', () => {
  const seen = visibleOriginals([asTool(single)], revisions)
  assert.equal(deduplicateOriginals(single, { ...snapshot, revision: 'later' }, seen).value, single)
  assert.equal(deduplicateOriginals(single, { ...snapshot, projectId: 'other' }, seen).value, single)
  for (const field of [{ text_offset: 500 }, { text: excerpt.text + '新' }]) {
    const other = { ...single, data: { ...single.data, ...field } }
    assert.equal(deduplicateOriginals(other, snapshot, seen).value, other)
  }
  assert.equal(deduplicateOriginals(single, snapshot, visibleOriginals([asTool(single)], new Map())).value, single)
})

test('a mixed page keeps the new record, event follow-up and its exact continuation', () => {
  const fresh = { ...excerpt, event_seq: 4, text: 'new verification' }
  const batch = { status: 'ok', data: { ...data, format: 'visible_sources', records: [excerpt, fresh], event_followup: { example: true } } }
  const result = deduplicateOriginals(batch, snapshot, visibleOriginals([asTool(single)], revisions))
  assert.equal(result.records, 1)
  assert.equal(result.value.data.records[0].format, 'visible_source_reference')
  assert.deepEqual(result.value.data.records[1], fresh)
  assert.deepEqual(result.value.data.next, data.next)
  assert.deepEqual(result.value.data.event_followup, batch.data.event_followup)
})
