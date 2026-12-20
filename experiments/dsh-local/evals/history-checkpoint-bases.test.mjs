import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { identity, preflightHistoryExit, MAX_CHECKPOINT_RECEIPTS } from './history-exit.mjs'
import { checkpointHash, applySyntheticCheckpoint } from './history-checkpoints-fixture.mjs'
import { planningBasisFixture, advanceSyntheticRound } from './history-checkpoint-bases-fixture.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
async function fixture(t) {
  const f = await planningBasisFixture()
  t.after(() => f.dispose())
  return f
}
function review(f) { return preflightHistoryExit(f.advanced, { planningBases: f.planningBases }) }
function expectBlocked(report, code) {
  assert.equal(report.status, 'blocked', JSON.stringify(report.blockers))
  assert.equal(report.candidate, null)
  assert.ok(report.blockers.some(item => item.code === code), JSON.stringify(report.blockers))
}
function retargetBasis(f, mutate) {
  const oldKey = Object.keys(f.planningBases)[0], basis = f.planningBases[oldKey]
  mutate(basis)
  const key = checkpointHash(basis)
  delete f.planningBases[oldKey]
  f.planningBases[key] = basis
  const receipt = f.advanced.checkpoint_receipts[0]
  receipt.base_input_sha256 = key
  const record = f.advanced.snapshot.events[receipt.checkpoint_seq]
  record.data.source.base_input_sha256 = key
  receipt.checkpoint_event_sha256 = checkpointHash(record)
}

test('a new sealed topic and explicit current task use frozen history plus current retention state', async t => {
  const f = await fixture(t), before = identity({ input: f.advanced, bases: f.planningBases }), liveSeq = f.session.seq
  const legacy = preflightHistoryExit(f.advanced)
  expectBlocked(legacy, 'checkpoint_plan_mismatch')
  const report = review(f)
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.equal(report.checkpoint_review.historical, 'verified_snapshot_only')
  assert.equal(report.checkpoint_review.current, 'passed_snapshot_checks')
  assert.equal(report.checkpoint_audit[0].planning_basis, 'frozen_input')
  assert.equal(report.candidate.event_id, f.input.archive.events[0].id)
  assert.equal(report.event_audit.at(-1).reason, 'current_event')
  assert.equal(report.event_audit.at(-2).reason, 'recent_sealed_event')
  assert.ok(report.retained_nodes.some(node => node.seq === f.advanced.required.find(item => item.kind === 'current_task').seq))
  assert.equal(report.input_sha256, legacy.input_sha256)
  assert.notEqual(report.planning_bases_sha256, legacy.planning_bases_sha256)
  assert.equal(report.executable, false)
  assert.equal(report.live_state_checked, false)
  assert.deepEqual(review(f), report)
  assert.equal(identity({ input: f.advanced, bases: f.planningBases }), before)
  assert.equal(f.session.seq, liveSeq)
})

test('classification metadata changes preserve historical validity and appear in the current audit', async t => {
  const f = await fixture(t), before = identity(f.planningBases)
  Object.assign(f.advanced.archive.events[0], { title: 'New display title', event_type: 'work',
    tags: ['reviewed'], retained: true, updated_at: '2026-11-08T08:00:00Z' })
  const report = review(f)
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.ok(report.checkpoint_audit[0].metadata_changes.includes('event_type'))
  assert.ok(report.checkpoint_audit[0].metadata_changes.includes('tags'))
  assert.equal(report.event_audit[0].event_type, 'work')
  assert.deepEqual(report.event_audit[0].tags, ['reviewed'])
  assert.equal(report.event_audit[0].retained, true)
  assert.equal(identity(f.planningBases), before)
})

test('explicit frozen mode never falls back when the matching planning input is missing', async t => {
  const f = await fixture(t)
  f.planningBases = {}
  expectBlocked(review(f), 'checkpoint_planning_basis_missing')
})

test('a modified frozen input is rejected even though its lookup key remains unchanged', async t => {
  const f = await fixture(t)
  Object.values(f.planningBases)[0].required[0].text += ' CHANGED'
  expectBlocked(review(f), 'checkpoint_planning_basis_changed')
})

test('a basis inherited from an object prototype is not an explicitly supplied index entry', async t => {
  const f = await fixture(t)
  const inherited = Object.create(f.planningBases)
  const report = preflightHistoryExit(f.advanced, { planningBases: inherited })
  expectBlocked(report, 'checkpoint_planning_basis_missing')
})

test('rehashing a foreign planning scope cannot attach it to the current checkpoint', async t => {
  const f = await fixture(t)
  retargetBasis(f, basis => { basis.scope.project_id = randomUUID() })
  expectBlocked(review(f), 'checkpoint_planning_basis_scope_mismatch')
})

test('rehashing a different original log cannot replace the actual historical prefix', async t => {
  const f = await fixture(t)
  retargetBasis(f, basis => {
    const seq = basis.snapshot.events.find(event => event.type === 'user/message').seq
    basis.snapshot.events[seq].data.content[0].text += ' CHANGED'
    basis.archive.records.find(record => record.event_seq === seq).raw_event = structuredClone(basis.snapshot.events[seq])
  })
  expectBlocked(review(f), 'checkpoint_planning_basis_prefix_mismatch')
})

test('a rehashed basis must still reproduce an eligible original plan', async t => {
  const f = await fixture(t)
  retargetBasis(f, basis => { basis.estimated_token_limit = 1 })
  expectBlocked(review(f), 'checkpoint_plan_mismatch')
})

for (const [name, change, code] of [
  ['released old event', f => { f.advanced.archive.events[0].status = 'released' }, 'event_not_active_or_summary_missing'],
  ['changed sealed summary', f => { f.advanced.archive.events[0].summary.facts.push('Changed summary') }, 'checkpoint_current_source_changed'],
  ['changed immutable source time', f => { f.advanced.archive.events[0].occurred_start_at = '2026-11-08T00:00:00Z' }, 'checkpoint_current_source_changed'],
  ['missing current original record', f => { f.advanced.archive.records.splice(3, 1) }, 'source_record_missing'],
  ['new required declaration points into retired history', f => {
    const old = f.first.previous_preview.candidate.surface_nodes[0]
    f.advanced.required.push({ id: 'new-required-old-node', kind: 'project_constraint', seq: old, text: 'SYNTHETIC_OLD_QUESTION' })
  }, 'required_context_missing'],
]) test('historical verification is distinct from stopping on ' + name, async t => {
  const f = await fixture(t)
  change(f)
  const report = review(f)
  expectBlocked(report, code)
  assert.equal(report.checkpoint_review.historical, 'verified_snapshot_only')
  assert.equal(report.checkpoint_review.current, 'blocked')
  assert.equal(report.checkpoint_audit[0].current_applicability, 'blocked')
  assert.equal(report.retained_nodes.length, f.advanced.observation.surface_nodes.length)
})

test('deleted backend records stop current use while the supplied historical snapshot is only audited', async t => {
  const f = await fixture(t), eventId = f.advanced.archive.events[0].id
  f.advanced.archive.events = f.advanced.archive.events.filter(event => event.id !== eventId)
  f.advanced.archive.records = f.advanced.archive.records.filter(record => record.event_id !== eventId)
  f.advanced.archive.receipts[0].status = 'deleted'
  f.advanced.archive.receipts[0].event_id = null
  const report = review(f)
  expectBlocked(report, 'invalid_or_deleted_receipt')
  assert.equal(report.checkpoint_review.historical, 'verified_snapshot_only')
  assert.equal(report.checkpoint_review.current, 'blocked')
  assert.ok(report.blockers.some(item => item.code === 'checkpoint_current_event_unavailable'))
})

test('changed raw log plus matching current record still fails the frozen historical prefix check', async t => {
  const f = await fixture(t), seq = f.first.previous_preview.candidate.surface_nodes[0]
  f.advanced.snapshot.events[seq].data.content[0].text += ' CHANGED'
  f.advanced.archive.records.find(record => record.event_seq === seq).raw_event = structuredClone(f.advanced.snapshot.events[seq])
  expectBlocked(review(f), 'checkpoint_planning_basis_prefix_mismatch')
})

test('scope changes are stopped before a cross-project historical audit', async t => {
  const f = await fixture(t)
  f.advanced.scope.project_id = randomUUID()
  const report = review(f)
  expectBlocked(report, 'scope_mismatch')
  assert.equal(report.checkpoint_audit.length, 0)
})

test('two checkpoints remain valid after another topic; progression then stops at the next short old event', async t => {
  const f = await fixture(t)
  const second = applySyntheticCheckpoint(f.advanced, randomUUID(), { planningBases: f.planningBases })
  f.planningBases[second.previous_preview.input_sha256] = second.planning_base
  assert.equal(Object.keys(f.planningBases).length, 2)
  assert.ok(Object.values(f.planningBases).every(input => !Object.hasOwn(input, 'planningBases')))
  const later = advanceSyntheticRound(second.input)
  const report = preflightHistoryExit(later, { planningBases: f.planningBases })
  expectBlocked(report, 'no_safe_conversation_fragment')
  assert.equal(report.checkpoint_audit.length, 2)
  assert.equal(report.checkpoint_review.current, 'passed_snapshot_checks')
  assert.equal(report.event_audit[0].progress, 'no_original_conversation_remaining')
  assert.equal(report.progression.focus_event_id, later.archive.events[1].id)
  assert.ok(report.fragment_audit.every(item => item.reason === 'no_estimated_reduction'))
})

test('missing an earlier referenced basis prevents accepting a later checkpoint', async t => {
  const f = await fixture(t)
  const second = applySyntheticCheckpoint(f.advanced, randomUUID(), { planningBases: f.planningBases })
  const onlyLatest = { [second.previous_preview.input_sha256]: second.planning_base }
  const report = preflightHistoryExit(second.input, { planningBases: onlyLatest })
  expectBlocked(report, 'checkpoint_planning_basis_missing')
  assert.equal(report.checkpoint_review.historical, 'blocked')
})

test('basis store shape, count and per-input bytes are bounded', async t => {
  const f = await fixture(t)
  assert.throws(() => preflightHistoryExit(f.advanced, { planningBases: null }), /planning basis store/)
  const excessive = Object.fromEntries(Array.from({ length: MAX_CHECKPOINT_RECEIPTS + 1 }, (_, index) =>
    [index.toString(16).padStart(64, '0'), f.first.planning_base]))
  assert.throws(() => preflightHistoryExit(f.advanced, { planningBases: excessive }), /planning basis store/)
  const oversized = structuredClone(f.first.planning_base)
  oversized.note = 'x'.repeat(1048576)
  assert.throws(() => preflightHistoryExit(f.advanced, { planningBases: { [checkpointHash(oversized)]: oversized } }), /planning basis store/)
})

test('review does not claim historical verification when no checkpoint exists or the mode rejects replacements', async t => {
  const f = await fixture(t)
  const empty = preflightHistoryExit(f.first.planning_base, { planningBases: f.planningBases })
  assert.equal(empty.checkpoint_review.historical, 'not_needed')
  const unsupported = structuredClone(f.advanced)
  unsupported.selection_mode = 'whole_event'
  const report = preflightHistoryExit(unsupported, { planningBases: f.planningBases })
  expectBlocked(report, 'existing_surface_replacement_unsupported')
  assert.equal(report.checkpoint_review.historical, 'blocked')
  assert.equal(report.checkpoint_audit.length, 0)
})

test('CLI separates normal advance, release and missing basis and does not overwrite evidence', () => {
  const args = ['scripts/preview-history-checkpoint-bases.mjs', '--run-id', 'test-' + randomUUID()]
  const first = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'new-round.json'), 'utf8')
  assert.equal(JSON.parse(before).status, 'candidate_preview')
  const released = JSON.parse(readFileSync(join(directory, 'released-event.json'), 'utf8'))
  assert.equal(released.checkpoint_review.historical, 'verified_snapshot_only')
  assert.equal(released.checkpoint_review.current, 'blocked')
  const second = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'new-round.json'), 'utf8'), before)
})
