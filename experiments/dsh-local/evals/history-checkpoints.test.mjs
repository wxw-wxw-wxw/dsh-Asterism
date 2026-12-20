import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { CHECKPOINT_SOURCE, MAX_CHECKPOINT_RECEIPTS, identity, preflightHistoryExit, renderHistoryExit } from './history-exit.mjs'
import { checkpointFixture, applySyntheticCheckpoint, checkpointHash } from './history-checkpoints-fixture.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
async function fixture(t, options) {
  const f = await checkpointFixture(options)
  t.after(() => f.dispose())
  return f
}
function blocked(input, code) {
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'blocked', JSON.stringify(report.blockers))
  assert.equal(report.candidate, null)
  assert.ok(report.blockers.some(item => item.code === code), JSON.stringify(report.blockers))
  assert.equal(report.retained_nodes.length, input.observation.surface_nodes.length)
  return report
}
function checkpoint(input) { return input.snapshot.events[input.checkpoint_receipts[0].checkpoint_seq] }
function rehash(input) { input.checkpoint_receipts[0].checkpoint_event_sha256 = checkpointHash(checkpoint(input)) }

test('two synthetic checkpoints verify their prefixes, continue the same event, then stop idempotently', async t => {
  const { input, session } = await fixture(t)
  const original = identity(input), liveSeq = session.seq
  const first = applySyntheticCheckpoint(input)
  const afterFirst = preflightHistoryExit(first.input)
  assert.equal(afterFirst.status, 'candidate_preview', JSON.stringify(afterFirst.blockers))
  assert.equal(afterFirst.checkpoint_audit.length, 1)
  assert.equal(afterFirst.candidate.event_id, first.previous_preview.candidate.event_id)
  assert.ok(afterFirst.candidate.surface_nodes.every(seq => !first.previous_preview.candidate.surface_nodes.includes(seq)))
  assert.ok(afterFirst.retained_nodes.some(item => item.seq === first.event.seq && item.reason === 'verified_checkpoint'))
  assert.ok(!afterFirst.injection_audit.some(item => item.seq === first.event.seq))
  const second = applySyntheticCheckpoint(first.input)
  const beforeReview = identity(second.input), done = preflightHistoryExit(second.input)
  assert.equal(done.status, 'no_candidates', JSON.stringify(done.blockers))
  assert.equal(done.candidate, null)
  assert.equal(done.checkpoint_audit.length, 2)
  assert.equal(done.event_audit[0].progress, 'no_original_conversation_remaining')
  assert.ok(done.retained_nodes.some(item => item.reason === 'preserved_injection'))
  assert.ok(done.retained_nodes.some(item => item.reason === 'recent_sealed_event'))
  assert.ok(done.retained_nodes.some(item => item.reason === 'current_event'))
  assert.ok(second.input.required.every(item => done.retained_nodes.some(node => node.seq === item.seq)))
  assert.deepEqual(preflightHistoryExit(second.input), done)
  assert.equal(identity(second.input), beforeReview)
  assert.equal(identity(second.input.archive), identity(input.archive))
  assert.equal(identity(input), original)
  assert.equal(session.seq, liveSeq)
  assert.equal(done.executable, false)
  assert.equal(done.live_state_checked, false)
  assert.equal(done.model_dispatched, false)
  assert.doesNotMatch(JSON.stringify(done), /SYNTHETIC_SNAPSHOT_PRIVATE|SYNTHETIC_PLUGIN_PRIVATE/)
})

test('short remaining originals do not become a false completion or permit jumping to another event', async t => {
  const { input } = await fixture(t, { longPrefix: false })
  const first = applySyntheticCheckpoint(input)
  const report = blocked(first.input, 'no_safe_conversation_fragment')
  assert.equal(report.checkpoint_audit.length, 1)
  assert.ok(!report.event_audit[0].progress)
  assert.equal(report.fragment_audit[0].reason, 'no_estimated_reduction')
})

const mutations = [
  ['missing receipt', input => { input.checkpoint_receipts = [] }, 'checkpoint_receipt_missing'],
  ['duplicate receipt', input => { input.checkpoint_receipts.push(structuredClone(input.checkpoint_receipts[0])) }, 'checkpoint_receipt_invalid'],
  ['receipt for a missing node', input => { input.checkpoint_receipts[0].checkpoint_seq++ }, 'checkpoint_receipt_without_replacement'],
  ['invalid operation identity', input => { input.checkpoint_receipts[0].operation_id = 'not-an-operation-id' }, 'checkpoint_receipt_invalid'],
  ['changed base fingerprint', input => { input.checkpoint_receipts[0].base_input_sha256 = '0'.repeat(64) }, 'checkpoint_plan_mismatch'],
  ['changed candidate fingerprint', input => { input.checkpoint_receipts[0].candidate_sha256 = '0'.repeat(64) }, 'checkpoint_plan_mismatch'],
  ['changed event fingerprint', input => { input.checkpoint_receipts[0].checkpoint_event_sha256 = '0'.repeat(64) }, 'checkpoint_record_changed'],
  ['changed body', input => { checkpoint(input).data.content[0].text += ' CHANGED' }, 'checkpoint_record_changed'],
  ['changed body and rehashed receipt', input => { checkpoint(input).data.content[0].text += ' CHANGED'; rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['wrong project claim', input => { checkpoint(input).data.source.project_id = randomUUID(); rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['wrong session claim', input => { checkpoint(input).data.source.session_id = 'other-session'; rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['wrong event claim', input => { checkpoint(input).data.source.event_id = input.archive.events[1].id; rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['wrong operation claim', input => { checkpoint(input).data.source.operation_id = randomUUID(); rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['wrong base claim', input => { checkpoint(input).data.source.base_input_sha256 = '0'.repeat(64); rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['unowned replacement', input => { checkpoint(input).data.source.kind = 'memoryhub-spike'; rehash(input) }, 'existing_surface_replacement_unsupported'],
  ['extra cited protected source', input => { checkpoint(input).sourceEventSeqs.push(input.required[0].seq); rehash(input) }, 'checkpoint_provenance_or_coverage_mismatch'],
  ['changed archive summary', input => { input.archive.events[0].summary.facts.push('Changed evidence') }, 'checkpoint_plan_mismatch'],
  ['changed required declaration', input => { input.required[0].text = 'keep Python' }, 'checkpoint_plan_mismatch'],
  ['changed original and its archive copy', input => {
    const raw = input.snapshot.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
    raw.data.content[0].text += ' CHANGE'
    input.archive.records.find(record => record.event_seq === raw.seq).raw_event = structuredClone(raw)
  }, 'checkpoint_plan_mismatch'],
]
for (const [name, change, code] of mutations) test(name + ' blocks checkpoint acceptance', async t => {
  const f = await fixture(t), first = applySyntheticCheckpoint(f.input)
  const input = structuredClone(first.input)
  change(input)
  blocked(input, code)
})

test('source kind and a plausible body alone never establish ownership', async t => {
  const { input } = await fixture(t)
  const first = applySyntheticCheckpoint(input)
  delete first.input.checkpoint_receipts
  blocked(first.input, 'checkpoint_receipt_missing')
})

test('receipt chains reject repeated operation identities and too many entries before replaying prefixes', async t => {
  const { input } = await fixture(t)
  const first = applySyntheticCheckpoint(input), second = applySyntheticCheckpoint(first.input)
  const repeated = structuredClone(second.input)
  repeated.checkpoint_receipts[1].operation_id = repeated.checkpoint_receipts[0].operation_id
  blocked(repeated, 'checkpoint_receipt_invalid')
  const excessive = structuredClone(first.input)
  excessive.checkpoint_receipts = Array.from({ length: MAX_CHECKPOINT_RECEIPTS + 1 }, () => structuredClone(first.receipt))
  blocked(excessive, 'checkpoint_receipts_invalid_or_limit')
})

test('old whole-event mode still rejects replacements and cannot opt in through a receipt', async t => {
  const { input } = await fixture(t)
  const first = applySyntheticCheckpoint(input)
  first.input.selection_mode = 'whole_event'
  blocked(first.input, 'existing_surface_replacement_unsupported')
})

test('busy and missing original source protections apply before checkpoint verification', async t => {
  const { input } = await fixture(t)
  const first = applySyntheticCheckpoint(input)
  const busy = structuredClone(first.input)
  busy.observation.activity = 'running'
  blocked(busy, 'session_busy')
  const missing = structuredClone(first.input)
  missing.archive.records.splice(3, 1)
  blocked(missing, 'source_record_missing')
})

test('earlier archived report shapes still render without the new checkpoint audit field', async t => {
  const { input } = await fixture(t)
  const report = preflightHistoryExit(input)
  delete report.checkpoint_audit
  assert.match(renderHistoryExit(report), /只读快照/)
})

test('synthetic checkpoint source is explicitly experimental and CLI never overwrites prior evidence', () => {
  assert.match(CHECKPOINT_SOURCE, /eval$/)
  const args = ['scripts/preview-history-checkpoints.mjs', '--run-id', 'test-' + randomUUID()]
  const first = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'finished-originals.json'), 'utf8')
  assert.equal(JSON.parse(before).status, 'no_candidates')
  assert.equal(JSON.parse(readFileSync(join(directory, 'tampered-checkpoint.json'), 'utf8')).status, 'blocked')
  const second = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'finished-originals.json'), 'utf8'), before)
})
