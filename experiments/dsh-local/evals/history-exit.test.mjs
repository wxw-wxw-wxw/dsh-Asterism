import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSurface } from '@deepseek-ai/dsh-session'
import { historyExitFixture, summary } from './history-exit-fixture.mjs'
import { snapshotMessage } from './history-exit-segments-fixture.mjs'
import { applySyntheticCheckpoint } from './history-checkpoints-fixture.mjs'
import { advanceSyntheticRound } from './history-checkpoint-bases-fixture.mjs'
import { identity, preflightHistoryExit, renderHistoryExit } from './history-exit.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
async function fixture(t, options) {
  const f = await historyExitFixture(options)
  t.after(() => f.dispose())
  return f
}
function blocked(input, code) {
  const result = preflightHistoryExit(input)
  assert.equal(result.status, 'blocked', JSON.stringify(result.blockers))
  assert.equal(result.candidate, null)
  assert.ok(result.blockers.some(item => item.code === code), JSON.stringify(result.blockers))
  assert.equal(result.retained_nodes.length, input.observation.surface_nodes.length)
  return result
}
function editBoth(input, seq, change) {
  // Native query messages are frozen; forge only a detached test copy, never the live message.
  input.snapshot.events[seq] = structuredClone(input.snapshot.events[seq])
  change(input.snapshot.events[seq])
  input.archive.records.find(record => record.event_seq === seq).raw_event = structuredClone(input.snapshot.events[seq])
}

test('complete E1 is one preview candidate; recent E2, open E3 and required nodes remain unchanged', async t => {
  const { input, session } = await fixture(t)
  const before = identity(input), beforeSeq = session.seq, nodes = [...session.surface.nodes]
  const result = preflightHistoryExit(input)
  assert.equal(result.status, 'candidate_preview', JSON.stringify(result.blockers))
  assert.equal(result.candidate.event_id, input.archive.events[0].id)
  assert.ok(result.retained_nodes.some(node => node.reason === 'recent_sealed_event'))
  assert.ok(result.retained_nodes.some(node => node.reason === 'current_event'))
  assert.ok(input.required.every(item => result.retained_nodes.some(node => node.seq === item.seq)))
  assert.equal(result.executable, false)
  assert.equal(result.live_state_checked, false)
  assert.equal(result.model_dispatched, false)
  assert.ok(result.budget.surface_after_estimated_tokens < result.budget.surface_before_estimated_tokens)
  assert.ok(result.budget.proposed_estimated_tokens <= 1800)
  assert.equal(result.budget.actual_provider_tokens, null)
  assert.doesNotMatch(result.candidate.replacement_text, /OLD_DEBUG_DETAIL/)
  assert.deepEqual(preflightHistoryExit(input), result)
  assert.equal(identity(input), before)
  assert.equal(session.seq, beforeSeq)
  assert.deepEqual(session.surface.nodes, nodes)
})

test('real-shaped interleaved runtime-context is blocked with position but no injected body in the report', async t => {
  const { input } = await fixture(t, { runtimeContext: true })
  const result = blocked(input, 'unknown_injection_inside_candidate')
  assert.equal(result.blockers[0].seq, input.snapshot.events.find(event => event.data.source?.kind === 'runtime-context').seq)
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_NATIVE_PRIVATE/)
  assert.doesNotMatch(renderHistoryExit(result), /SYNTHETIC_NATIVE_PRIVATE/)
})

const cases = [
  ['project mismatch', x => { x.archive.project.id = randomUUID() }, 'scope_mismatch'],
  ['current directory escapes root', x => { x.scope.current_cwd = resolve(x.scope.root_path, '..') }, 'scope_mismatch'],
  ['fork inherited source', x => { x.snapshot.inheritedEventCount = 1 }, 'inherited_source_unsupported'],
  ['missing receipt despite full source copy', x => { x.archive.receipts.shift() }, 'record_scope_header_or_receipt'],
  ['deleted receipt', x => { x.archive.receipts[0].status = 'deleted' }, 'invalid_or_deleted_receipt'],
  ['source page missing', x => { x.archive.records.splice(3, 1) }, 'source_record_missing'],
  ['source differs with same record count', x => { x.archive.records[3].raw_event.time++ }, 'source_content_mismatch'],
  ['wrong source header', x => { x.archive.records[0].source_header.version++ }, 'record_scope_header_or_receipt'],
  ['foreign session record', x => { x.archive.records[0].dsh_session_id = 'other-session' }, 'record_scope_header_or_receipt'],
  ['released event', x => { x.archive.events[0].status = 'released' }, 'event_not_active_or_summary_missing'],
  ['duplicate receipt', x => { x.archive.receipts.push(structuredClone(x.archive.receipts[0])) }, 'invalid_or_deleted_receipt'],
  ['generic archived notification', x => { x.trigger.kind = 'archived' }, 'trigger_not_latest_sealing'],
  ['stale sealing notification', x => { x.trigger.event_id = x.archive.events[0].id }, 'trigger_not_latest_sealing'],
  ['active agent', x => { x.observation.activity = 'running' }, 'session_busy'],
  ['stale surface order', x => { x.observation.surface_nodes.reverse() }, 'stale_surface_observation'],
  ['stale content generation', x => { x.observation.content_generation++ }, 'stale_surface_observation'],
  ['missing explicit required text', x => { x.required[0].text = 'not present in the source' }, 'required_context_missing'],
  ['missing current task declaration', x => { x.required.pop() }, 'required_context_invalid'],
  ['required text exceeds budget', x => { x.estimated_token_limit = 1 }, 'required_over_budget'],
  ['checkpoint exceeds remaining budget', x => { x.estimated_token_limit = 80 }, 'proposed_over_budget'],
]
for (const [name, change, code] of cases) test(name + ' fails closed', async t => {
  const { input } = await fixture(t)
  change(input)
  blocked(input, code)
})

test('an explicit constraint inside the oldest event blocks it rather than choosing a different event', async t => {
  const { input } = await fixture(t)
  const event = input.snapshot.events.find(event => event.type === 'user/message')
  input.required.push({ id: 'old-constraint', kind: 'project_constraint', seq: event.seq, text: 'EVENT_1: investigate' })
  blocked(input, 'required_inside_candidate')
})

test('a later system instruction inside the candidate is protected independently of node zero', async t => {
  const { input } = await fixture(t, { runtimeContext: true })
  const seq = input.snapshot.events.find(event => event.data.source?.kind === 'runtime-context').seq
  editBoth(input, seq, event => {
    event.type = 'system/message'
    event.data = structuredClone(input.snapshot.events.find(event => event.type === 'system/message').data)
  })
  blocked(input, 'instruction_inside_candidate')
})

for (const [name, change] of [
  ['unmatched call', input => {
    const seq = input.snapshot.events.find(event => event.type === 'tool/call').seq
    editBoth(input, seq, event => { event.data.callId = 'orphan' })
  }],
  ['wrong tool step', input => {
    const seq = input.snapshot.events.find(event => event.type === 'tool/result').seq
    editBoth(input, seq, event => { event.data.step++ })
  }],
  ['result preceding the raw call', input => {
    const first = input.snapshot.events.find(event => event.type === 'tool/call').seq
    const second = input.snapshot.events.find(event => event.type === 'tool/result').seq
    const call = structuredClone(input.snapshot.events[first]), result = structuredClone(input.snapshot.events[second])
    input.snapshot.events[first] = { ...result, seq: first }
    input.snapshot.events[second] = { ...call, seq: second }
    for (const seq of [first, second]) input.archive.records.find(record => record.event_seq === seq).raw_event = structuredClone(input.snapshot.events[seq])
    input.observation.surface_nodes = foldSurface(input.snapshot.events).nodes
  }],
]) test(name + ' is rejected even when the archive matches the edited raw log', async t => {
  const { input } = await fixture(t)
  change(input)
  blocked(input, 'tool_relationship_invalid')
})

test('only one sealed event leaves no old candidate', async t => {
  const { input } = await fixture(t, { eventCount: 2 })
  const result = preflightHistoryExit(input)
  assert.equal(result.status, 'no_candidates')
  assert.equal(result.candidate, null)
  assert.equal(result.retained_nodes.length, input.observation.surface_nodes.length)
})

test('an open raw turn overrides an idle label', async t => {
  const { input } = await fixture(t)
  input.snapshot.events.pop()
  input.observation.through_seq--
  blocked(input, 'open_turn')
})

test('native compaction/replacement is not reverse-engineered into event originals', async t => {
  const { input, session, ctx, turns } = await fixture(t)
  const nodes = session.surface.nodes.filter(seq => seq >= turns[0][0].seq && seq <= turns[0].at(-1).seq).slice(1)
  session.append('user/message', createUserMessage({ source: { kind: 'memoryhub-spike' },
    content: [{ type: 'text', text: 'Unowned checkpoint' }] }), {
    surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes,
  })
  input.snapshot = await ctx.sessionQuery.readSession(session.id)
  input.observation = { ...input.observation, through_seq: input.snapshot.events.length - 1,
    surface_nodes: [...session.surface.nodes], content_generation: session.surface.contentGeneration }
  blocked(input, 'existing_surface_replacement_unsupported')
})

test('replacement without an estimated reduction is blocked', async t => {
  const { input } = await fixture(t)
  const seq = input.snapshot.events.find(event => event.type === 'tool/result').seq
  editBoth(input, seq, event => { event.data.message.content = [{ type: 'text', text: 'short' }] })
  blocked(input, 'no_estimated_reduction')
})

test('receipt and object-key order do not change event chronology or source equivalence', async t => {
  const { input } = await fixture(t)
  const before = preflightHistoryExit(input)
  input.archive.receipts.reverse()
  input.archive.records.reverse()
  for (const record of input.archive.records) record.raw_event = Object.fromEntries(Object.entries(record.raw_event).reverse())
  const after = preflightHistoryExit(input)
  assert.equal(after.status, 'candidate_preview')
  assert.deepEqual(after.candidate, before.candidate)
  assert.deepEqual(after.event_audit, before.event_audit)
})

test('CLI generates two synthetic previews and refuses to overwrite prior evidence', () => {
  const id = 'test-' + randomUUID()
  const args = ['scripts/preview-history-exit.mjs', '--run-id', id]
  const first = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'clean.json'), 'utf8')
  assert.equal(JSON.parse(before).executable, false)
  assert.equal(JSON.parse(readFileSync(join(directory, 'native-context.json'), 'utf8')).status, 'blocked')
  const second = spawnSync(process.execPath, args, { cwd: runtime, encoding: 'utf8', windowsHide: true })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'clean.json'), 'utf8'), before)
})

for (const mode of ['whole event', 'preserved snapshot fragment', 'frozen basis after new round', 'successor after covered event']) test(
  'real isolated FastAPI receipts and paged originals validate without changes: ' + mode, async t => {
  const segmentation = mode !== 'whole event', frozenBasis = mode === 'frozen basis after new round'
  const successor = mode === 'successor after covered event'
  const directory = join(runtime, '.state', 'exit-backend-' + randomUUID())
  mkdirSync(directory)
  const info = spawnSync(join(backend, '.venv/Scripts/python.exe'), ['-c',
    'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
  assert.equal(info.status, 0, info.stderr)
  const [python, packages] = JSON.parse(info.stdout)
  const child = spawn(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
    cwd: backend, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      PYTHONPATH: packages, MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(directory, 'test.db').replaceAll('\\', '/') },
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed })
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Temporary backend startup timed out')), 20000)
    let output = ''
    const collect = bytes => {
      output += bytes.toString()
      const match = output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', reject)
    closed.then(() => { clearTimeout(timer); reject(new Error('Temporary backend exited')) })
  })
  let requests = 0
  async function api(path, method = 'GET', body) {
    requests++
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    assert.ok(response.ok, `Fixture API status ${response.status}`)
    return response.json()
  }
  const owner = await api('/projects', 'POST', { name: 'Exit fixture', root_path: directory, capture_enabled: true })
  const f = await fixture(t, { projectId: owner.id, rootPath: owner.root_path,
    ...(segmentation ? { runtimeMessages: [snapshotMessage()] } : {}),
    ...(frozenBasis || successor ? { firstQuestionText: 'Synthetic long original question. '.repeat(200) } : {}),
    ...(successor ? { eventCount: 4 } : {}) })
  if (segmentation) f.input.selection_mode = 'preserve_injections'
  if (successor) {
    const question = f.turns[1].find(event => event.type === 'user/message')
    editBoth(f.input, question.seq, event => { event.data.content[0].text = 'Synthetic successor source. '.repeat(200) })
    f.turns = f.turns.map(turn => turn.map(event => f.input.snapshot.events[event.seq]))
  }
  const base = `/projects/${owner.id}`, streamPath = base + '/streams/' + f.session.id
  for (const [index, events] of f.turns.entries()) {
    const state = await api(streamPath)
    await api(streamPath + '/turns', 'POST', { project_revision: owner.updated_at,
      expected_previous_end_seq: state.last_end_seq, expected_current_event_id: state.current_event?.id ?? null,
      expected_event_updated_at: state.current_event?.updated_at ?? null,
      source_header: f.input.snapshot.session, events,
      analysis: { action: index === 0 ? 'start' : 'switch', reason: 'Synthetic fixture',
        title: 'Event ' + index, event_type: 'debug', summary } })
  }
  async function archive() {
    const stream = await api(streamPath), events = [], receipts = [], records = []
    for (const turn of f.turns) {
      const receipt = await api(streamPath + '/turns/' + turn.at(-1).seq)
      receipts.push(receipt)
      events.push(await api(base + '/events/' + receipt.event_id))
      for (let offset = 0; ; offset += 2) {
        const page = await api(base + '/events/' + receipt.event_id + '/records?limit=2&offset=' + offset)
        records.push(...page)
        if (page.length < 2) break
      }
    }
    return { project: await api(base), stream, events, receipts, records }
  }
  f.input.archive = await archive()
  f.input.trigger.event_id = f.input.archive.receipts.at(-1).sealed_event_id
  let current = f.input, options = {}
  if (frozenBasis) {
    const first = applySyntheticCheckpoint(f.input)
    options = { planningBases: { [first.previous_preview.input_sha256]: first.planning_base } }
    current = advanceSyntheticRound(first.input)
    const receipt = current.archive.receipts.at(-1)
    const events = current.snapshot.events.slice(receipt.start_seq, receipt.end_seq + 1)
    const state = await api(streamPath)
    await api(streamPath + '/turns', 'POST', { project_revision: owner.updated_at,
      expected_previous_end_seq: state.last_end_seq, expected_current_event_id: state.current_event.id,
      expected_event_updated_at: state.current_event.updated_at, source_header: current.snapshot.session, events,
      analysis: { action: 'switch', reason: 'Synthetic new topic', title: 'New requirement', event_type: 'work', summary } })
    f.turns.push(events)
    // Exercise a real user-editable metadata field without changing frozen source/summary.
    await api(base + '/events/' + f.input.archive.events[0].id, 'PATCH', { event_type: 'work', tags: ['reviewed'], retained: true })
    current.archive = await archive()
    current.trigger.event_id = current.archive.receipts.at(-1).sealed_event_id
  }
  if (successor) {
    const first = applySyntheticCheckpoint(f.input)
    options = { planningBases: { [first.previous_preview.input_sha256]: first.planning_base } }
    const second = applySyntheticCheckpoint(first.input, randomUUID(), options)
    options.planningBases[second.previous_preview.input_sha256] = second.planning_base
    current = second.input
  }
  const before = identity(current.archive), beforeSeq = f.session.seq, requestCount = requests
  const result = preflightHistoryExit(current, options)
  assert.equal(result.status, 'candidate_preview', JSON.stringify(result.blockers))
  assert.equal(result.candidate.event_id, f.input.archive.events[successor ? 1 : 0].id)
  if (segmentation) {
    assert.equal(result.injection_audit[0].classification, 'runtime_snapshot_consistent')
    assert.equal(result.candidate.coverage, 'conversation_fragment')
    assert.ok(result.retained_nodes.some(node => node.seq === result.injection_audit[0].seq))
  }
  if (frozenBasis) {
    assert.equal(result.checkpoint_review.historical, 'verified_snapshot_only')
    assert.equal(result.checkpoint_review.current, 'passed_snapshot_checks')
    assert.ok(result.checkpoint_audit[0].metadata_changes.includes('event_type'))
    assert.equal(result.event_audit[0].event_type, 'work')
  }
  if (successor) {
    assert.deepEqual(result.progression.completed_event_ids, [f.input.archive.events[0].id])
    assert.equal(result.checkpoint_audit.length, 2)
    assert.equal(result.checkpoint_review.current, 'passed_snapshot_checks')
    const third = applySyntheticCheckpoint(current, randomUUID(), options)
    options.planningBases[third.previous_preview.input_sha256] = third.planning_base
    const done = preflightHistoryExit(third.input, options)
    assert.equal(done.status, 'no_candidates', JSON.stringify(done.blockers))
    assert.equal(done.progression.completed_event_ids.length, 2)
    assert.equal(done.checkpoint_audit.length, 3)
  }
  assert.equal(requests, requestCount, 'Planner makes no HTTP requests or writes')
  assert.equal(f.session.seq, beforeSeq)
  assert.equal(identity(await archive()), before)
})
