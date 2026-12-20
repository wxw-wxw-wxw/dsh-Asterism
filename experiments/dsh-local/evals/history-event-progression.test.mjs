import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { identity, preflightHistoryExit, renderHistoryExit } from './history-exit.mjs'
import { checkpointHash } from './history-checkpoints-fixture.mjs'
import { advanceSyntheticRound } from './history-checkpoint-bases-fixture.mjs'
import { eventProgressionFixture, applyProgressionCheckpoint } from './history-event-progression-fixture.mjs'

async function fixture(t, options) {
  const f = await eventProgressionFixture(options)
  t.after(() => f.dispose())
  return f
}
function finishFirst(input) {
  const first = applyProgressionCheckpoint(input)
  return applyProgressionCheckpoint(first.input, first.planningBases)
}
function review(state) { return preflightHistoryExit(state.input, { planningBases: state.planningBases }) }
function stopped(report, code) {
  assert.equal(report.status, 'blocked', JSON.stringify(report.blockers))
  assert.equal(report.candidate, null)
  assert.ok(report.blockers.some(item => item.code === code), JSON.stringify(report.blockers))
}

test('fully covered E1 advances to E2 while preserving injections, required nodes and the retention window', async t => {
  const f = await fixture(t), original = identity(f.input), seq = f.session.seq
  const complete = finishFirst(f.input)
  const before = identity(complete)
  const report = preflightHistoryExit(complete.input, { planningBases: complete.planningBases })
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.equal(report.candidate.event_id, f.input.archive.events[1].id)
  assert.equal(report.event_audit[0].progress, 'no_original_conversation_remaining')
  assert.ok(report.retained_nodes.some(node => node.reason === 'preserved_injection'))
  assert.ok(report.retained_nodes.some(node => node.reason === 'verified_checkpoint'))
  assert.ok(report.retained_nodes.some(node => node.reason === 'recent_sealed_event'))
  assert.ok(report.retained_nodes.some(node => node.reason === 'current_event'))
  assert.ok(complete.input.required.every(item => report.retained_nodes.some(node => node.seq === item.seq)))
  assert.equal(report.executable, false)
  assert.equal(report.live_state_checked, false)
  assert.equal(report.model_dispatched, false)
  assert.deepEqual(preflightHistoryExit(complete.input, { planningBases: complete.planningBases }), report)
  assert.equal(identity(complete), before)
  assert.equal(identity(f.input), original)
  assert.equal(f.session.seq, seq)
  assert.deepEqual(report.progression.completed_event_ids, [f.input.archive.events[0].id])
  assert.deepEqual(report.progression.examined_event_ids, f.input.archive.events.slice(0, 2).map(event => event.id))
  assert.equal(report.progression.focus_event_id, f.input.archive.events[1].id)
  assert.doesNotMatch(renderHistoryExit(report), /SYNTHETIC_SNAPSHOT_PRIVATE|SYNTHETIC_PLUGIN_PRIVATE/)
})

test('several fully covered events advance in source order and stop before recent/open events', async t => {
  const f = await fixture(t, { eventCount: 5 })
  let state = finishFirst(f.input)
  for (const row of f.input.archive.events.slice(1, -2)) {
    assert.equal(review(state).candidate.event_id, row.id)
    state = applyProgressionCheckpoint(state.input, state.planningBases)
  }
  const report = review(state)
  assert.equal(report.status, 'no_candidates', JSON.stringify(report.blockers))
  assert.deepEqual(report.progression.completed_event_ids, f.input.archive.events.slice(0, -2).map(row => row.id))
  assert.equal(report.progression.scan_complete, true)
  assert.equal(report.progression.focus_event_id, null)
  assert.equal(report.candidate, null)
  assert.equal(report.retained_nodes.length, state.input.observation.surface_nodes.length)
  assert.ok(report.event_audit.slice(-2).every(row => !row.progress))
  assert.ok(report.retained_nodes.some(node => node.reason === 'preserved_injection'))
  assert.equal(report.checkpoint_audit.length, 4)
  assert.equal(identity(state.input.archive), identity(f.input.archive))
  assert.deepEqual(review(state), report)
})

test('a candidate at E2 produces a verifiable next checkpoint without swallowing E1 injections or checkpoints', async t => {
  const f = await fixture(t), complete = finishFirst(f.input)
  const preview = review(complete)
  const third = applyProgressionCheckpoint(complete.input, complete.planningBases)
  const report = review(third)
  assert.equal(report.status, 'no_candidates', JSON.stringify(report.blockers))
  assert.equal(report.checkpoint_audit.length, 3)
  assert.equal(report.checkpoint_review.historical, 'verified_snapshot_only')
  assert.ok(preview.candidate.surface_nodes.every(seq => !report.retained_nodes.some(node => node.seq === seq)))
  for (const node of preview.retained_nodes) assert.ok(report.retained_nodes.some(item => item.seq === node.seq))
  assert.equal(Object.keys(third.planningBases).length, 3)
  assert.ok(Object.values(third.planningBases).every(input => !Object.hasOwn(input, 'planningBases')))
})

test('short residuals stop at E1 even when E2 has a profitable candidate', async t => {
  const f = await fixture(t, { longPrefix: false }), state = applyProgressionCheckpoint(f.input)
  const report = review(state)
  stopped(report, 'no_safe_conversation_fragment')
  assert.equal(report.progression.focus_event_id, f.input.archive.events[0].id)
  assert.deepEqual(report.progression.completed_event_ids, [])
  assert.deepEqual(report.progression.examined_event_ids, [f.input.archive.events[0].id])
  assert.equal(report.fragment_audit[0].reason, 'no_estimated_reduction')
  assert.ok(!report.event_audit[0].progress)
})

test('a required node in the next old event stops there rather than skipping to a third old event', async t => {
  const f = await fixture(t, { eventCount: 5 }), state = finishFirst(f.input)
  const source = state.input.archive.records.find(record => record.event_id === state.input.archive.events[1].id
    && record.raw_event.type === 'user/message')
  state.input.required.push({ id: 'next-event-required', kind: 'current_work', seq: source.event_seq,
    text: 'SYNTHETIC_SUCCESSOR_DETAIL' })
  const report = review(state)
  stopped(report, 'required_inside_candidate')
  assert.equal(report.progression.focus_event_id, f.input.archive.events[1].id)
  assert.equal(report.progression.examined_event_ids.length, 2)
  assert.ok(report.retained_nodes.some(node => node.seq === source.event_seq && node.reason === 'explicit_required'))
})

test('tool relationships crossing preserved injection boundaries stop before the next old event', async t => {
  const f = await fixture(t, { crossToolPair: true }), state = { input: f.input, planningBases: {} }
  const report = review(state)
  stopped(report, 'no_safe_conversation_fragment')
  assert.equal(report.progression.focus_event_id, f.input.archive.events[0].id)
  assert.ok(report.fragment_audit.some(item => item.reason === 'tool_pair_crosses_fragment_boundary'))
})

test('budget failure at the next event keeps its originals and does not advance further', async t => {
  const f = await fixture(t, { eventCount: 5 }), state = finishFirst(f.input)
  state.input.estimated_token_limit = 80
  const report = review(state)
  stopped(report, 'no_safe_conversation_fragment')
  assert.equal(report.progression.focus_event_id, f.input.archive.events[1].id)
  assert.ok(report.fragment_audit.every(item => item.reason === 'proposed_over_budget'))
  assert.equal(report.retained_nodes.length, state.input.observation.surface_nodes.length)
})

test('removing an original surface marker cannot forge absence or completion', async t => {
  const f = await fixture(t)
  const question = f.input.snapshot.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
  delete question.surfaceOp
  f.input.archive.records.find(record => record.event_seq === question.seq).raw_event = structuredClone(question)
  const report = preflightHistoryExit(f.input, { planningBases: {} })
  stopped(report, 'invalid_session_projection')
  assert.equal(report.progression, undefined)
})

test('new rounds and allowed metadata edits preserve historical validation when advancing', async t => {
  const f = await fixture(t), state = finishFirst(f.input)
  state.input = advanceSyntheticRound(state.input)
  state.input.archive.events[0].tags = ['reviewed']
  state.input.archive.events[0].retained = true
  const report = review(state)
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.equal(report.candidate.event_id, state.input.archive.events[1].id)
  assert.equal(report.event_audit.at(-2).reason, 'recent_sealed_event')
  assert.equal(report.checkpoint_review.current, 'passed_snapshot_checks')
  assert.ok(report.checkpoint_audit.every(item => item.metadata_changes.includes('retained')))
})

test('receipt order, metadata and retention flags never change successor chronology', async t => {
  const f = await fixture(t, { eventCount: 5 }), state = finishFirst(f.input)
  const expected = review(state).candidate
  state.input.archive.receipts.reverse()
  state.input.archive.records.reverse()
  state.input.archive.events.reverse()
  for (const event of state.input.archive.events) {
    event.retained = true
    event.updated_at = '2026-11-08T09:00:00Z'
  }
  const report = review(state)
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.deepEqual(report.candidate, expected)
})

for (const [name, change, code] of [
  ['missing historical basis', state => { delete state.planningBases[Object.keys(state.planningBases)[0]] }, 'checkpoint_planning_basis_missing'],
  ['released covered event', state => { state.input.archive.events[0].status = 'released' }, 'event_not_active_or_summary_missing'],
  ['missing old source', state => { state.input.archive.records.splice(3, 1) }, 'source_record_missing'],
  ['changed covered summary', state => { state.input.archive.events[0].summary.facts.push('Changed') }, 'checkpoint_current_source_changed'],
  ['unknown replacement', state => {
    const receipt = state.input.checkpoint_receipts[0], event = state.input.snapshot.events[receipt.checkpoint_seq]
    event.data.source.kind = 'unknown'
    receipt.checkpoint_event_sha256 = checkpointHash(event)
  }, 'existing_surface_replacement_unsupported'],
  ['different scope', state => { state.input.scope.session_id = 'other-session' }, 'scope_mismatch'],
]) test(name + ' stops before any event progression', async t => {
  const f = await fixture(t), state = finishFirst(f.input)
  change(state)
  const report = review(state)
  stopped(report, code)
  assert.equal(report.progression, undefined)
  assert.equal(report.retained_nodes.length, state.input.observation.surface_nodes.length)
})

test('CLI separates next event, all covered and short residual without overwriting prior evidence', () => {
  const args = ['scripts/preview-history-event-progression.mjs', '--run-id', 'test-' + randomUUID()]
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const first = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'next-event.json'), 'utf8')
  assert.equal(JSON.parse(before).status, 'candidate_preview')
  assert.equal(JSON.parse(readFileSync(join(directory, 'all-covered.json'), 'utf8')).status, 'no_candidates')
  assert.equal(JSON.parse(readFileSync(join(directory, 'short-residual.json'), 'utf8')).status, 'blocked')
  const second = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'next-event.json'), 'utf8'), before)
})
