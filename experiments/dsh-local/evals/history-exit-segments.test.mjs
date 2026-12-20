import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import SystemPrompt, { joinContextSections, renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import { segmentFixture, snapshotMessage } from './history-exit-segments-fixture.mjs'
import { identity, preflightHistoryExit, renderHistoryExit } from './history-exit.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
const hash = value => createHash('sha256').update(identity(value)).digest('hex')
async function fixture(t, options) {
  const f = await segmentFixture(options)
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
function editBoth(input, seq, mutate) {
  input.snapshot.events[seq] = structuredClone(input.snapshot.events[seq])
  mutate(input.snapshot.events[seq])
  input.archive.records.find(item => item.event_seq === seq).raw_event = structuredClone(input.snapshot.events[seq])
}

test('explicit mode preserves native snapshots in place and selects only one balanced conversation fragment', async t => {
  const { input, session } = await fixture(t)
  const before = identity(input), beforeSeq = session.seq
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview', JSON.stringify(report.blockers))
  assert.equal(report.candidate.coverage, 'conversation_fragment')
  assert.equal(JSON.parse(report.candidate.replacement_text).coverage, 'conversation_fragment')
  assert.deepEqual(report.fragment_audit.map(item => item.reason), ['no_estimated_reduction', 'selected'])
  assert.equal(report.candidate.event_id, input.archive.events[0].id)
  const injection = report.injection_audit[0], original = input.snapshot.events[injection.seq]
  assert.equal(injection.classification, 'runtime_snapshot_consistent')
  assert.equal(injection.action, 'preserve_in_place')
  assert.equal(injection.surface_index, input.observation.surface_nodes.indexOf(injection.seq))
  assert.equal(injection.event_sha256, hash(original))
  assert.deepEqual(injection.section_names, ['working-directory:current', 'fixture:plugin-context'])
  assert.ok(report.retained_nodes.some(item => item.seq === injection.seq && item.reason === 'preserved_injection'))
  assert.ok(report.candidate.remaining_event_surface_nodes.includes(injection.seq))
  assert.ok(!report.candidate.surface_nodes.includes(injection.seq))
  assert.ok(input.required.every(item => report.retained_nodes.some(node => node.seq === item.seq)))
  assert.ok(report.retained_nodes.some(item => item.reason === 'current_event'))
  assert.ok(report.retained_nodes.some(item => item.reason === 'recent_sealed_event'))
  assert.equal(report.executable, false)
  assert.equal(report.live_state_checked, false)
  assert.ok(report.budget.surface_after_estimated_tokens < report.budget.surface_before_estimated_tokens)
  assert.doesNotMatch(JSON.stringify(report), /SYNTHETIC_SNAPSHOT_PRIVATE|SYNTHETIC_PLUGIN_PRIVATE/)
  assert.doesNotMatch(renderHistoryExit(report), /SYNTHETIC_SNAPSHOT_PRIVATE|SYNTHETIC_PLUGIN_PRIVATE/)
  assert.deepEqual(preflightHistoryExit(input), report)
  assert.equal(identity(input), before)
  assert.equal(session.seq, beforeSeq)
})

test('old mode still blocks the original interleaving and mode participates in the input fingerprint', async t => {
  const { input } = await fixture(t)
  const segmented = preflightHistoryExit(input)
  delete input.selection_mode
  const legacy = blocked(input, 'unknown_injection_inside_candidate')
  assert.notEqual(legacy.input_sha256, segmented.input_sha256)
})

test('native replacement on a detached synthetic replay leaves preserved content and relative order intact', async t => {
  const { input, session } = await fixture(t)
  const liveSeq = session.seq, report = preflightHistoryExit(input), candidate = report.candidate
  assert.ok(candidate)
  const replay = Session.create(input.snapshot.session.id, input.snapshot.events, input.snapshot.session, 0)
  const originalInjections = replay.deriveMessages().filter(message => message.source?.kind === 'runtime-context')
  const kept = replay.surface.nodes.filter(seq => !candidate.surface_nodes.includes(seq))
  const replacement = replay.append('user/message', createUserMessage({ source: { kind: 'memoryhub-spike' },
    content: [{ type: 'text', text: candidate.replacement_text }] }), {
    surfaceOp: { op: 'replace', startSeq: candidate.start_seq, endSeq: candidate.end_seq },
    sourceEventSeqs: candidate.surface_nodes,
  })
  assert.deepEqual(replay.surface.nodes.filter(seq => seq !== replacement.seq), kept)
  assert.deepEqual(replay.deriveMessages().filter(message => message.source?.kind === 'runtime-context'), originalInjections)
  assert.equal(session.seq, liveSeq, 'Only the detached synthetic replay is changed')
  assert.equal(report.executable, false)
})

test('tool calls and results on opposite sides of an injection cannot be retired separately', async t => {
  const { input } = await fixture(t, { crossToolPair: true })
  const report = blocked(input, 'no_safe_conversation_fragment')
  assert.equal(report.fragment_audit.length, 2)
  assert.ok(report.fragment_audit.every(item => item.reason === 'tool_pair_crosses_fragment_boundary'))
  assert.ok(!report.blockers.some(item => item.code === 'tool_relationship_invalid'), 'Original full turn is paired; only the cut is unsafe')
})

test('all old, new and clearing snapshots remain; newest does not authorize removing older nodes', async t => {
  const { input } = await fixture(t, { runtimeMessages: [snapshotMessage('OLD_PRIVATE'), snapshotMessage('NEW_PRIVATE'),
    { source: { kind: 'runtime-context' }, text: 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.' }] })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.equal(report.injection_audit.length, 3)
  assert.ok(report.injection_audit.every(item => report.retained_nodes.some(node => node.seq === item.seq)))
  assert.ok(report.injection_audit.every(item => !report.candidate.surface_nodes.includes(item.seq)))
  assert.doesNotMatch(JSON.stringify(report), /OLD_PRIVATE|NEW_PRIVATE/)
})

test('legacy undeclared runtime context is preserved without inventing its meaning', async t => {
  const { input } = await fixture(t, { runtimeMessages: [{ source: { kind: 'runtime-context' }, text: 'UNDECLARED_PRIVATE' }] })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.equal(report.injection_audit[0].classification, 'runtime_context_undeclared')
  assert.doesNotMatch(JSON.stringify(report), /UNDECLARED_PRIVATE/)
})

test('other injected sources are preserved, not silently reclassified as user conversation', async t => {
  const { input } = await fixture(t, { runtimeMessages: [{ source: { kind: 'fixture-plugin-context' }, text: 'CUSTOM_PRIVATE' }] })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.equal(report.injection_audit[0].classification, 'other_injection')
  assert.ok(report.retained_nodes.some(node => node.seq === report.injection_audit[0].seq))
  assert.doesNotMatch(JSON.stringify(report), /CUSTOM_PRIVATE/)
})

test('snapshot metadata/body mismatch affects audit only and cannot authorize deleting the snapshot', async t => {
  const message = snapshotMessage()
  message.text = 'MISMATCHED_PRIVATE'
  const { input } = await fixture(t, { runtimeMessages: [message] })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.equal(report.injection_audit[0].classification, 'runtime_snapshot_mismatch')
  assert.ok(!report.candidate.surface_nodes.includes(report.injection_audit[0].seq))
  assert.doesNotMatch(JSON.stringify(report), /MISMATCHED_PRIVATE/)
})

test('explicit required material remains a hard event-level blocker', async t => {
  const { input } = await fixture(t)
  const original = input.snapshot.events.find(event => event.type === 'user/message')
  input.required.push({ id: 'old-constraint', kind: 'project_constraint', seq: original.seq, text: 'EVENT_1: investigate' })
  blocked(input, 'required_inside_candidate')
})

test('later system instructions are not bypassed by segmentation', async t => {
  const { input } = await fixture(t)
  const injection = input.snapshot.events.find(event => event.data.source?.kind === 'runtime-context')
  editBoth(input, injection.seq, event => {
    event.type = 'system/message'
    event.data = structuredClone(input.snapshot.events.find(event => event.type === 'system/message').data)
  })
  blocked(input, 'instruction_inside_candidate')
})

for (const [name, change, code] of [
  ['missing archive record', input => { input.archive.records.splice(3, 1) }, 'source_record_missing'],
  ['busy session', input => { input.observation.activity = 'running' }, 'session_busy'],
  ['stale snapshot', input => { input.observation.through_seq-- }, 'stale_surface_observation'],
]) test('segmentation still rejects ' + name, async t => {
  const { input } = await fixture(t)
  change(input)
  blocked(input, code)
})

test('every fragment still has to fit the declared memory payload estimate', async t => {
  const { input } = await fixture(t)
  input.estimated_token_limit = 80
  const report = blocked(input, 'no_safe_conversation_fragment')
  assert.ok(report.fragment_audit.every(item => item.reason === 'proposed_over_budget'))
})

test('no useful reduction keeps all fragments, even though injections can be avoided', async t => {
  const { input } = await fixture(t)
  const seq = input.snapshot.events.find(event => event.type === 'tool/result').seq
  editBoth(input, seq, event => { event.data.message.content = [{ type: 'text', text: 'short' }] })
  const report = blocked(input, 'no_safe_conversation_fragment')
  assert.ok(report.fragment_audit.every(item => item.reason === 'no_estimated_reduction'))
})

test('when two fragments are eligible only the first is selected', async t => {
  const { input } = await fixture(t)
  const seq = input.snapshot.events.find(event => event.type === 'user/message').seq
  editBoth(input, seq, event => { event.data.content = [{ type: 'text', text: 'LONG_OLD_QUESTION '.repeat(300) }] })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.deepEqual(report.fragment_audit.map(item => item.reason), ['selected', 'deferred_one_fragment_limit'])
  assert.deepEqual(report.candidate.surface_nodes, [seq])
})

test('selection remains within the oldest event rather than jumping to another old event', async t => {
  const { input } = await fixture(t, { eventCount: 4 })
  const report = preflightHistoryExit(input)
  assert.equal(report.status, 'candidate_preview')
  assert.equal(report.candidate.event_id, input.archive.events[0].id)
  assert.ok(report.event_audit.filter(event => event.reason === 'older_sealed_event').length > 1)
})

test('unknown selection modes do not fall back to a more permissive policy', async t => {
  const { input } = await fixture(t)
  input.selection_mode = 'remove_native_context'
  assert.throws(() => preflightHistoryExit(input), /selection mode/)
})

test('native public assembly renders named snapshots but does not persist required-provider flags in sections', async t => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt).await()
  t.after(() => ctx.fiber.dispose())
  let body = 'CURRENT_DIRECTORY_A'
  ctx.systemPrompt.context({ name: 'fixture:required-context', order: 1, required: true, text: () => body })
  const assembly = await ctx.systemPrompt.assemble()
  const old = renderContextSections(assembly)
  assert.deepEqual(old, [{ name: 'fixture:required-context', text: 'CURRENT_DIRECTORY_A' }])
  body = 'CURRENT_DIRECTORY_B'
  const updated = renderContextSections(ctx.systemPrompt.refreshContext(assembly))
  assert.deepEqual(updated, [{ name: 'fixture:required-context', text: 'CURRENT_DIRECTORY_B' }])
  assert.deepEqual(Object.keys(updated[0]).sort(), ['name', 'text'])
  assert.match(joinContextSections(updated), /supersedes earlier runtime-context snapshots/)
  assert.match(joinContextSections(updated), /CURRENT_DIRECTORY_B/)
  assert.match(joinContextSections(old), /CURRENT_DIRECTORY_A/)
})

test('segmented CLI generates candidate and tool-boundary counterexample without overwriting evidence', () => {
  const args = ['scripts/preview-history-exit-segments.mjs', '--run-id', 'test-' + randomUUID()]
  const first = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'preserved-snapshot.json'), 'utf8')
  assert.equal(JSON.parse(before).candidate.coverage, 'conversation_fragment')
  assert.equal(JSON.parse(readFileSync(join(directory, 'cross-tool-pair.json'), 'utf8')).status, 'blocked')
  const second = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'preserved-snapshot.json'), 'utf8'), before)
})
