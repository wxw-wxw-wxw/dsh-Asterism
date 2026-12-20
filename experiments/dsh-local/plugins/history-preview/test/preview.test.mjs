import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test, { before, after } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Query from '@deepseek-ai/dsh-session-query-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { historyExitFixture, summary } from '../../../evals/history-exit-fixture.mjs'
import { identity, preflightHistoryExit, renderHistoryExit } from '../../../evals/history-exit.mjs'
import { PreviewScheduler } from '../src/scheduler.mjs'
import { collectInput, readPlan, observe } from '../src/source.mjs'
import * as PreviewPlugin from '../src/index.mjs'
import { patchRuntime, patchWriterProof } from '../../../native-patches/request-pause.mjs'
import * as StartupGate from '../../startup-gate/src/index.mjs'
import * as MemoryTools from '../../memory-tools/src/index.ts'
import { eventPayloadHash, inspectOperation, PAYLOAD_HASH_FORMAT, SOURCE_KIND, verifyOperationBarrier } from '../../operation-readback/src/index.mjs'
import { withCommittedCheckpoints } from '../src/checkpoints.mjs'
import { executeHistoryExit } from '../src/execute.mjs'

const runtime = fileURLToPath(new URL('../../../', import.meta.url))
const backend = fileURLToPath(new URL('../../../../../backend/', import.meta.url))
const state = join(runtime, '.state', 'history-preview-test-' + randomUUID())
mkdirSync(state)
let origin, child, closed
before(async () => {
  const probe = spawnSync(join(backend, '.venv/Scripts/python.exe'), ['-c',
    'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
  assert.equal(probe.status, 0, probe.stderr)
  const [python, packages] = JSON.parse(probe.stdout)
  child = spawn(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
    cwd: backend, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: packages, MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(state, 'test.db').replaceAll('\\', '/') } })
  closed = new Promise(resolve => child.once('close', resolve))
  origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Temporary backend timed out')), 20000)
    let output = ''
    const collect = bytes => { output += bytes; const found = output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)
      if (found) { clearTimeout(timer); resolve(found[1]) } }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    child.once('error', reject)
    closed.then(() => { clearTimeout(timer); reject(new Error('Temporary backend exited')) })
  })
})
after(async () => { if (child?.exitCode === null) child.kill(); await closed })
async function api(path, method = 'GET', body) {
  const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  assert.ok(response.ok, `Fixture API ${response.status}`)
  return response.status === 204 ? null : response.json()
}
async function until(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) { if (Date.now() > deadline) throw new Error('Observation timed out'); await delay(10) }
}
async function fixture(t, { persisted = false, execute = false, eventCount = 3, secondQuestionText, runtimeContext,
  modelHandler, wireScheduler = true, usageAudit = false } = {}) {
  const directory = join(state, randomUUID()); mkdirSync(directory)
  const owner = await api('/projects', 'POST', { name: 'Synthetic preview', root_path: directory, capture_enabled: true })
  const base = `/projects/${owner.id}`, f = await historyExitFixture({ projectId: owner.id, rootPath: directory,
    eventCount, secondQuestionText, runtimeContext })
  t.after(() => f.dispose())
  const ctx = new Context(), published = [], reports = [], errors = [], holds = []
  let modelEntries = 0
  if (usageAudit) {
    await ctx.plugin(LlmRuntime).await()
    class FixtureAdapter extends LlmAdapter {
      stream(request) { return modelHandler(request, ++modelEntries) }
    }
    ctx.llm.registerAdapter(['forbidden'], new FixtureAdapter())
  } else ctx.provide('llm', { prepareCall(config) {
    if (!modelHandler) { modelEntries++; throw new Error('MODEL_FORBIDDEN') }
    return { config, stream: request => modelHandler(request, ++modelEntries) }
  } })
  ctx.provide('workingDirectory', { get: session => session.header.cwd })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry]) await ctx.plugin(plugin).await()
  if (persisted) await ctx.plugin(Persistence, { root: join(directory, 'sessions'), compression: 'none' }).await()
  await ctx.plugin(Query, { path: ':memory:', openAt: 'never' }).await()
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
  await ctx.plugin(Tools).await(); await ctx.plugin(Executor).await(); await ctx.plugin(AgentLoop, { agents: [] }).await()
  if (!modelHandler) ctx.on('agent/pre-step', async () => ({ kind: 'reject' }))
  if (modelHandler) {
    ctx.systemPrompt.section({ name: 's5-synthetic-project-constraint', order: 0, text: f.input.required[0].text })
    await ctx.plugin(MemoryTools, { projectId: owner.id, backendUrl: origin, usageAudit }).await()
  }
  if (execute) await ctx.plugin(StartupGate, { projectId: owner.id, rootPath: directory, backendUrl: origin, recover: true }).await()
  ctx.on('agent/error', ({ error }) => errors.push(error))
  const handle = await ctx.agents.create({ sessionId: f.input.scope.session_id, meta: { cwd: directory },
    seed: f.input.snapshot.events, agentOptions: { provider: 'forbidden', model: 'none' } })
  const agent = handle.agent, snapshot = await ctx.sessionQuery.readSession(agent.id), receipts = []
  for (const [index, events] of f.turns.entries()) {
    const stream = await api(`${base}/streams/${agent.id}`)
    receipts.push(await api(`${base}/streams/${agent.id}/turns`, 'POST', { project_revision: owner.updated_at,
      expected_previous_end_seq: stream.last_end_seq, expected_current_event_id: stream.current_event?.id ?? null,
      expected_event_updated_at: stream.current_event?.updated_at ?? null,
      source_header: snapshot.session, events, analysis: { action: index === 0 ? 'start' : 'switch',
        reason: 'Fixed synthetic proposal', title: 'Event ' + index,
        event_type: index === 1 && secondQuestionText ? 'chat' : 'debug', summary } }))
  }
  const plan = { version: 1, project_id: owner.id, sessions: [{ session_id: agent.id,
    required: f.input.required, estimated_token_limit: 1800 }] }
  const config = { projectId: owner.id, backendUrl: origin, planFile: join(directory, 'plan.json') }
  const save = () => writeFileSync(config.planFile, JSON.stringify(plan))
  save()
  const notice = { projectId: owner.id, sessionId: agent.id, eventId: receipts.at(-1).sealed_event_id }
  let reads = 0
  const scheduler = new PreviewScheduler({ projectId: owner.id, getAgent: id => ctx.agents.get(id),
    collect: async (agent, notice, signal) => {
      reads++
      const source = await collectInput(ctx, config, agent, notice, signal)
      return execute && wireScheduler ? withCommittedCheckpoints(source, { ...config, sessionId: agent.id, signal }) : source
    },
    execute: execute && wireScheduler ? (...args) => executeHistoryExit(ctx, config, ...args) : undefined,
    publish: item => published.push(item), report: item => reports.push(item) })
  t.after(async () => {
    for (const hold of holds) hold.resolve()
    await scheduler.stop(); await handle.dispose(); await ctx.fiber.dispose()
    if (!modelHandler) assert.equal(modelEntries, 0)
    assert.deepEqual(errors, [])
  })
  return { ctx, agent, handle, scheduler, owner, base, config, notice, receipts, plan, save, published, reports, holds,
    reads: () => reads }
}

test('real temporary API plus native maintenance produce a read-only candidate from fresh originals', async t => {
  const f = await fixture(t), before = identity(observe(f.agent)), rows = await api(f.base + '/events')
  const original = f.scheduler.collect
  let input
  f.scheduler.collect = async (...args) => { const source = await original(...args); input = source.input; return source }
  const methods = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => { methods.push(options?.method ?? 'GET'); return realFetch(url, options) })
  f.scheduler.notify(f.notice)
  await f.scheduler.tick()
  assert.equal(f.published.length, 1, JSON.stringify(f.reports))
  assert.equal(f.published[0].report.status, 'candidate_preview', JSON.stringify(f.published[0].report.blockers))
  assert.equal(f.published[0].report.executable, false)
  assert.equal(identity(observe(f.agent)), before)
  assert.deepEqual(await api(f.base + '/events'), rows)
  assert.ok(methods.length > 10 && methods.every(method => method === 'GET'))
  assert.equal(f.published[0].report.live_state_checked, false)
  // Synthetic evidence only, in this run's new temporary directory; never export real user sessions.
  writeFileSync(join(state, 'positive.input.json'), JSON.stringify(input, null, 2), { flag: 'wx' })
  writeFileSync(join(state, 'positive.report.json'), JSON.stringify(f.published[0].report, null, 2), { flag: 'wx' })
  writeFileSync(join(state, 'positive.md'), '来源：真实临时 API 与内存合成 Agent，零模型请求。\n\n' + renderHistoryExit(f.published[0].report), { flag: 'wx' })
  writeFileSync(join(state, 'positive.audit.json'), JSON.stringify({ methods, modelEntries: 0,
    before: JSON.parse(before), after: observe(f.agent), backendUnchanged: true }), { flag: 'wx' })
  console.info('[history-preview-evidence]', JSON.stringify({ directory: state }))
})

test('real native planning input can be frozen separately and a non-candidate Delete purges it', async t => {
  const f = await fixture(t), original = f.scheduler.collect
  let input
  f.scheduler.collect = async (...args) => { const source = await original(...args); input = source.input; return source }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published[0].report.status, 'candidate_preview')
  const before = identity(observe(f.agent)), operationId = randomUUID()
  const saved = await api(f.base + '/operations', 'POST', { operation_id: operationId,
    candidate_event_id: f.published[0].report.candidate.event_id, planning_input: input })
  assert.equal(saved.stage, 'evidence_only')
  const body = await api(f.base + '/operations/' + operationId + '/evidence')
  assert.equal(body.executable, false)
  assert.deepEqual(body.body.planning_input, input)
  assert.notEqual(f.notice.eventId, saved.candidate_event_id)
  await api(f.base + '/events/' + f.notice.eventId, 'DELETE')
  const audit = await api(f.base + '/operations/' + operationId)
  assert.equal(audit.evidence_state, 'purged')
  const removed = await fetch(origin + f.base + '/operations/' + operationId + '/evidence')
  assert.equal(removed.status, 410)
  assert.equal(identity(observe(f.agent)), before)
})

test('real SQLite pause is adopted on native JSONL resume before the queued input can be claimed', {
  skip: patchRuntime().targets.every(target => target.state === 'original') ? 'Requires the optional native request-pause patch' : false,
}, async t => {
  const f = await fixture(t, { persisted: true }), original = f.scheduler.collect
  let input
  f.scheduler.collect = async (...args) => { const source = await original(...args); input = source.input; return source }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published[0].report.status, 'candidate_preview')
  const operationId = randomUUID(), operation = `${f.base}/operations/${operationId}`
  await api(f.base + '/operations', 'POST', { operation_id: operationId,
    candidate_event_id: f.published[0].report.candidate.event_id, planning_input: input })
  await api(operation + '/request-pause', 'PUT')
  const pending = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SYNTHETIC_STARTUP_PENDING' }] })
  f.agent.pauseRequests('synthetic_previous_process'); f.agent.followup(pending)
  await f.handle.dispose()
  await api(f.base, 'PATCH', { capture_enabled: false })
  await f.ctx.plugin(StartupGate, { projectId: f.owner.id, rootPath: f.owner.root_path, backendUrl: origin }).await()
  const claimed = []
  f.ctx.on('agent/inbox/claimed', ({ message }) => claimed.push(message.id))
  const resumed = await f.ctx.agents.resume({ resumeSessionId: f.notice.sessionId,
    agentOptions: { provider: 'forbidden', model: 'none' } })
  try {
    const later = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SYNTHETIC_AFTER_RESUME' }] })
    resumed.agent.followup(later); await resumed.agent.whenIdle()
    assert.deepEqual(resumed.agent.requestPauseReasons, ['replacement_unresolved'])
    assert.deepEqual(resumed.agent.inbox.nextTurn.map(message => message.id), [pending.id, later.id])
    assert.deepEqual(claimed, [])
  } finally { await resumed.dispose() }
})

test('readback joins real SQLite intent to one visible JSONL record without resolving the pause', async t => {
  const f = await fixture(t, { persisted: true }), original = f.scheduler.collect
  let input
  f.scheduler.collect = async (...args) => { const value = await original(...args); input = value.input; return value }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  const candidate = f.published[0].report.candidate, operationId = randomUUID(), op = `${f.base}/operations/${operationId}`
  const saved = await api(f.base + '/operations', 'POST', { operation_id: operationId,
    candidate_event_id: candidate.event_id, planning_input: input })
  const pause = await api(op + '/request-pause', 'PUT')
  assert.equal(await f.ctx.sessions.flush(f.agent.session), true)
  const inspect = () => inspectOperation(f.ctx.sessionPersistence, { backendUrl: origin, projectId: f.owner.id,
    sessionId: f.agent.id, operationId, signal: AbortSignal.timeout(5000) })
  const before = await inspect()
  assert.equal(before.status, 'record_not_observed', JSON.stringify(before))
  const message = createUserMessage({ source: { kind: SOURCE_KIND, version: 1, project_id: f.owner.id,
    session_id: f.agent.id, operation_id: operationId, event_id: candidate.event_id, evidence_sha256: saved.evidence_sha256 },
    content: [{ type: 'text', text: candidate.replacement_text }] })
  const replacement = { surfaceOp: { op: 'replace', startSeq: candidate.start_seq, endSeq: candidate.end_seq },
    sourceEventSeqs: candidate.surface_nodes }
  const expected = { evidence_sha256: saved.evidence_sha256, expected_seq: f.agent.session.seq,
    expected_payload_sha256: eventPayloadHash({ type: 'user/message', data: message, ...replacement }), payload_hash_format: PAYLOAD_HASH_FORMAT }
  await api(op + '/application-intent', 'PUT', expected)
  // Only the synthetic test writes a native replacement. The inspector sees the independent disk read.
  const record = f.agent.session.append('user/message', message, replacement)
  assert.equal(await f.ctx.sessions.flush(f.agent.session), true)
  const readback = await inspect()
  assert.equal(readback.status, 'record_matches_intent', JSON.stringify(readback))
  assert.equal(readback.observed_seq, record.seq)
  assert.equal(readback.pause_required, true)
  const cli = spawnSync(process.execPath, ['--experimental-strip-types', join(runtime, 'scripts/inspect-operation.mjs'),
    '--project-id', f.owner.id, '--session-id', f.agent.id, '--operation-id', operationId,
    '--storage-root', join(f.owner.root_path, 'sessions'), '--compression', 'none', '--backend-url', origin],
  { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(JSON.parse(cli.stdout), readback)
  if (typeof f.agent.confirmSessionWriter === 'function') {
    const verify = () => verifyOperationBarrier(f.ctx, f.agent, { backendUrl: origin, projectId: f.owner.id,
      sessionId: f.agent.id, operationId, signal: AbortSignal.timeout(5000) })
    assert.equal((await verify()).reason, 'live_writer_or_pause_unavailable')
    f.agent.pauseRequests('replacement_unresolved')
    const fail = f.ctx.on('session/flush', () => { throw new Error('SYNTHETIC_UNCONFIRMED_BARRIER') })
    try { assert.equal((await verify()).reason, 'native_barrier_unconfirmed') }
    finally { fail() }
    const verified = await verify()
    assert.equal(verified.status, 'barrier_and_record_match', JSON.stringify(verified))
    assert.equal(verified.observed_event_sha256, readback.observed_event_sha256)
    assert.equal(verified.pause_required, true)
    assert.equal(f.agent.requestsPaused, true)
  }
  assert.equal(f.agent.session.seq, record.seq + 1)
  assert.deepEqual((await api(`${f.base}/operations/request-gate?session_id=${f.agent.id}`)).pause, pause)
  assert.equal((await api(op)).stage, 'evidence_only')
})

test('duplicate sealing is coalesced and successful notifications are not replayed', async t => {
  const f = await fixture(t)
  f.scheduler.notify(f.notice); f.scheduler.notify(f.notice)
  await f.scheduler.tick(); await f.scheduler.tick()
  assert.equal(f.reads(), 1)
  assert.equal(f.published.length, 1)
  await f.handle.dispose(); await f.scheduler.tick()
  assert.equal(f.scheduler.entries.size, 0)
})

test('another native maintenance owner defers the read without consuming a pending notification', async t => {
  const f = await fixture(t), hold = Promise.withResolvers(); f.holds.push(hold)
  const task = f.agent.runMaintenance(() => hold.promise)
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.reads(), 0)
  hold.resolve(); await task; await f.scheduler.tick()
  assert.equal(f.published.length, 1)
})

for (const [name, mutate] of [
  ['missing plan', f => { f.config.planFile += '.missing' }],
  ['wrong project', f => { f.plan.project_id = randomUUID(); f.save() }],
  ['missing session', f => { f.plan.sessions = []; f.save() }],
  ['missing required declaration', f => { f.plan.sessions[0].required = []; f.save() }],
  ['invalid budget', f => { f.plan.sessions[0].estimated_token_limit = 0; f.save() }],
]) test(name + ' pauses without guessing or repeatedly retrying', async t => {
  const f = await fixture(t); mutate(f)
  f.scheduler.notify(f.notice); await f.scheduler.tick(); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
  assert.equal(f.reads(), 1)
  assert.equal(f.reports[0].state, 'preview-paused')
  assert.ok(!JSON.stringify(f.reports).includes('PROJECT_CONSTRAINT'))
})

test('stale required text produces a blocked report with no candidate', async t => {
  const f = await fixture(t)
  f.plan.sessions[0].required[0].text = 'NOT_PRESENT'; f.save()
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published[0].report.status, 'blocked')
  assert.ok(f.published[0].report.blockers.some(item => item.code === 'required_context_missing'))
})

test('released or deleted source is not treated as usable archived evidence', async t => {
  const f = await fixture(t)
  await api(f.base + '/events/' + f.notice.eventId + '/release', 'POST')
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
  assert.equal(f.reports[0].code, 'not_confirmed_sealed')
})

test('a later accepted archive notification can rearm an incomplete read once', async t => {
  const f = await fixture(t)
  f.config.planFile += '.missing'
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  f.config.planFile = f.config.planFile.replace(/\.missing$/, '')
  f.scheduler.refresh(f.agent.id, 1000); await f.scheduler.tick(); await f.scheduler.tick()
  assert.equal(f.reads(), 2); assert.equal(f.published.length, 1)
})

test('unregistered Agent identities cannot run a stale notification', async t => {
  const f = await fixture(t)
  f.scheduler.notify(f.notice); await f.handle.dispose(); await f.scheduler.tick()
  assert.equal(f.reads(), 0)
})

test('manual plan size and scope are explicitly bounded', async t => {
  const f = await fixture(t)
  writeFileSync(f.config.planFile, ' '.repeat(65537))
  await assert.rejects(readPlan(f.config.planFile, f.owner.id, f.agent.id), error => error.previewCode === 'plan_too_large')
})

for (const [name, change, expected] of [
  ['plan edited', f => { f.plan.sessions[0].required[0].text = 'Changed'; f.save() }, 'plan_changed_during_read'],
  ['direct native log append', f => f.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'SYNTHETIC_CONCURRENT_APPEND' }] }), { surfaceOp: 'append' }), 'source_changed_during_read'],
  ['source released', f => api(f.base + '/events/' + f.notice.eventId + '/release', 'POST'), 'archive_changed_during_read'],
  ['source deleted', f => api(f.base + '/events/' + f.notice.eventId, 'DELETE'), 'archive_unavailable'],
]) test(name + ' during collection discards the pending report', async t => {
  const f = await fixture(t), original = f.scheduler.collect
  f.scheduler.collect = async (...args) => {
    const source = await original(...args), validate = source.validate
    source.validate = async () => { await change(f); await validate() }
    return source
  }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
  assert.equal(f.reports[0].code, expected)
})

test('a newer seal supersedes an in-flight preview and is checked separately', async t => {
  const f = await fixture(t), original = f.scheduler.collect
  let first = true
  f.scheduler.collect = async (...args) => {
    const source = await original(...args)
    if (first) { first = false; f.scheduler.notify({ ...f.notice, eventId: f.receipts[0].event_id }) }
    return source
  }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
  await f.scheduler.tick(); assert.equal(f.published.length, 1)
})

test('a newer archive watermark invalidates an in-flight report and rearms once', async t => {
  const f = await fixture(t), original = f.scheduler.collect
  let first = true
  f.scheduler.collect = async (...args) => {
    const source = await original(...args)
    if (first) { first = false; f.scheduler.refresh(f.agent.id, 1000) }
    return source
  }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
  await f.scheduler.tick(); assert.equal(f.published.length, 1)
})

test('stopping aborts in-flight reads and drains without cancelling user Agent activity', async t => {
  const f = await fixture(t), reached = Promise.withResolvers()
  f.scheduler.collect = async (_agent, _notice, signal) => {
    reached.resolve()
    await new Promise((resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  f.scheduler.notify(f.notice)
  const task = f.scheduler.tick()
  await reached.promise; await f.scheduler.stop(); await task
  assert.equal(f.published.length, 0)
  assert.equal(f.agent.status, 'idle')
  await f.agent.runMaintenance(async signal => assert.equal(signal.aborted, false))
})

test('identity replacement after collection discards the old Agent result', async t => {
  const f = await fixture(t), original = f.scheduler.collect
  f.scheduler.collect = async (...args) => {
    const source = await original(...args)
    f.scheduler.getAgent = () => undefined
    return source
  }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.published.length, 0)
})

test('wrong project notices are ignored before any source read', async t => {
  const f = await fixture(t)
  f.scheduler.notify({ ...f.notice, projectId: randomUUID() }); await f.scheduler.tick()
  assert.equal(f.reads(), 0)
})

test('opt-in plugin observes a manual close and only publishes a preview', async t => {
  const f = await fixture(t), results = []
  f.ctx.on('memoryhub/history-preview', value => results.push(value))
  let streamReads = 0
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url).endsWith('/streams/' + f.agent.id)) streamReads++
    return realFetch(url, options)
  })
  const plugin = f.ctx.plugin(PreviewPlugin, { ...f.config, intervalMs: 100 })
  await plugin.await()
  await until(() => streamReads >= 2)
  const current = await api(`${f.base}/streams/${f.agent.id}`)
  await api(`${f.base}/streams/${f.agent.id}/close`, 'POST', { expected_current_event_id: current.current_event.id })
  await until(() => results.length > 0)
  assert.equal(results[0].report.status, 'candidate_preview', JSON.stringify(results[0].report.blockers))
  assert.equal(results[0].report.candidate.event_id, f.receipts[0].event_id)
  await plugin.dispose()
})

test('opt-in plugin consumes only a sealing archive notice, not an ordinary continue notice', async t => {
  const f = await fixture(t), results = []
  f.ctx.on('memoryhub/history-preview', value => results.push(value))
  const plugin = f.ctx.plugin(PreviewPlugin, { ...f.config, intervalMs: 100 })
  await plugin.await()
  f.ctx.emit('memoryhub/turn-archived', { projectId: f.owner.id, sessionId: f.agent.id, endSeq: 1000 })
  await delay(30); assert.equal(results.length, 0)
  f.ctx.emit('memoryhub/turn-archived', { projectId: f.owner.id, sessionId: f.agent.id,
    endSeq: f.receipts.at(-1).end_seq, sealedEventId: f.notice.eventId })
  await until(() => results.length === 1)
  assert.equal(results[0].report.executable, false)
  await plugin.dispose()
})

const requiresWriter = patchRuntime().targets.some(target => target.state !== 'patched')
  || patchWriterProof().targets.some(target => target.state !== 'patched')
  ? 'Requires the two reviewed native patches' : false
const markers = async (ctx, agent) => (await ctx.sessionQuery.readSession(agent.id)).events
  .filter(event => event.data?.source?.kind === SOURCE_KIND)
const liveGate = f => api(`${f.base}/operations/request-gate?session_id=${f.agent.id}`)
const resolution = (f, id) => api(`${f.base}/operations/${id}/resolution`)

test('a lost terminal response is resolved without reappending or releasing another native hold', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true }), realFetch = globalThis.fetch
  let commitCalls = 0, unrelatedHold
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options)
    if (options?.method === 'PUT' && String(url).endsWith('/commit')) {
      assert.equal(response.status, 200)
      commitCalls++
      unrelatedHold = f.agent.pauseRequests('unrelated_test_hold')
      await response.body.cancel()
      throw new Error('SYNTHETIC_TERMINAL_RESPONSE_LOSS')
    }
    return response
  })
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.reports.at(-1)?.state, 'committed', JSON.stringify(f.reports))
  assert.equal(commitCalls, 1)
  assert.deepEqual(f.agent.requestPauseReasons, ['unrelated_test_hold'])
  assert.equal((await liveGate(f)).pause, null)
  assert.equal((await markers(f.ctx, f.agent)).length, 1)
  unrelatedHold.release()
  await f.scheduler.tick()
  assert.equal((await markers(f.ctx, f.agent)).length, 1)
})

test('an exception after native append is reconciled without replaying that append', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true })
  const append = f.agent.session.append
  let checkpointAppends = 0
  t.mock.method(f.agent.session, 'append', function (type, data, options) {
    const event = append.call(this, type, data, options)
    if (type === 'user/message' && data.source?.kind === SOURCE_KIND) {
      checkpointAppends++
      throw new Error('SYNTHETIC_AFTER_APPEND_FAILURE')
    }
    return event
  })
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.equal(f.reports.at(-1)?.state, 'committed', JSON.stringify(f.reports))
  assert.equal(checkpointAppends, 1)
  assert.equal((await markers(f.ctx, f.agent)).length, 1)
  assert.equal((await liveGate(f)).pause, null)
})

test('an unconfirmed flush leaves input paused and restart completes the exact record once', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true })
  const stopFailure = f.ctx.on('session/flush', () => { throw new Error('SYNTHETIC_UNCONFIRMED_BARRIER') })
  try {
    f.scheduler.notify(f.notice); await f.scheduler.tick()
    assert.equal(f.reports.at(-1)?.state, 'reconciliation_required', JSON.stringify(f.reports))
  } finally { stopFailure() }
  const [checkpoint] = await markers(f.ctx, f.agent), id = checkpoint.data.source.operation_id
  assert.equal((await liveGate(f)).pause.operation_id, id)
  assert.equal(await resolution(f, id), null)
  assert.deepEqual(f.agent.requestPauseReasons, ['replacement_unresolved'])
  const pending = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SYNTHETIC_PENDING' }] })
  f.agent.followup(pending)
  assert.equal(f.agent.inbox.nextTurn[0].id, pending.id)
  await f.handle.dispose()
  const claimed = []
  f.ctx.on('agent/inbox/claimed', ({ message }) => claimed.push(message.id))
  const reopened = await f.ctx.agents.resume({ resumeSessionId: f.agent.id, agentOptions: { provider: 'forbidden', model: 'none' } })
  try {
    await reopened.agent.whenIdle()
    assert.equal((await resolution(f, id)).state, 'committed')
    assert.equal((await liveGate(f)).pause, null)
    assert.equal(reopened.agent.requestsPaused, false)
    assert.deepEqual(claimed, [pending.id])
    assert.deepEqual(await markers(f.ctx, reopened.agent), [checkpoint])
  } finally { await reopened.dispose() }
})

test('new queued input before append aborts the old plan and keeps the original input identity', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true }), realFetch = globalThis.fetch
  const pending = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SYNTHETIC_NEW_WORK' }] })
  const claimed = []
  f.ctx.on('agent/inbox/claimed', ({ message }) => claimed.push(message.id))
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options)
    if (options?.method === 'PUT' && String(url).endsWith('/application-intent')) f.agent.followup(pending)
    return response
  })
  f.scheduler.notify(f.notice); await f.scheduler.tick(); await f.agent.whenIdle()
  const outcome = f.reports.at(-1)
  assert.equal(outcome.state, 'aborted', JSON.stringify(f.reports))
  assert.equal((await resolution(f, outcome.operationId)).state, 'aborted')
  assert.equal((await liveGate(f)).pause, null)
  assert.equal((await markers(f.ctx, f.agent)).length, 0)
  assert.deepEqual(claimed, [pending.id])
})

test('production retirement retains native injection and stops at an unprofitable earlier residue', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true, runtimeContext: true, eventCount: 4 })
  const before = await f.ctx.sessionQuery.readSession(f.agent.id)
  const injection = before.events.find(event => event.data?.source?.kind === 'runtime-context')
  f.scheduler.notify(f.notice); await f.scheduler.tick(); await f.scheduler.tick()
  assert.equal((await markers(f.ctx, f.agent)).length, 1, JSON.stringify(f.reports))
  assert.deepEqual(f.agent.session.eventAt(injection.seq), injection)
  assert.ok(f.agent.session.surface.nodes.includes(injection.seq))
  assert.equal(f.published.at(-1).report.status, 'blocked')
  assert.equal(f.published.at(-1).report.progression.focus_event_id, f.receipts[0].event_id)
})

test('failure to read back the frozen evidence leaves the native history unchanged', { skip: requiresWriter }, async t => {
  const f = await fixture(t, { persisted: true, execute: true }), realFetch = globalThis.fetch
  const before = observe(f.agent)
  t.mock.method(globalThis, 'fetch', (url, options) => String(url).endsWith('/evidence')
    ? Promise.resolve(new Response(null, { status: 503 })) : realFetch(url, options))
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  assert.deepEqual(observe(f.agent), before)
  assert.equal(f.agent.requestsPaused, false)
  assert.equal((await liveGate(f)).pause, null)
  assert.equal((await markers(f.ctx, f.agent)).length, 0)
})

test('startup keeps an applying operation paused when the marker is absent and does not spend a second attempt', {
  skip: requiresWriter,
}, async t => {
  const f = await fixture(t, { persisted: true, execute: true, wireScheduler: false })
  let input
  const collect = f.scheduler.collect
  f.scheduler.collect = async (...args) => { const source = await collect(...args); input = source.input; return source }
  f.scheduler.notify(f.notice); await f.scheduler.tick()
  const candidate = f.published[0].report.candidate, id = randomUUID(), op = `${f.base}/operations/${id}`
  const saved = await api(f.base + '/operations', 'POST', { operation_id: id,
    candidate_event_id: candidate.event_id, planning_input: input })
  await api(op + '/request-pause', 'PUT')
  await api(op + '/application-intent', 'PUT', { evidence_sha256: saved.evidence_sha256,
    expected_seq: input.snapshot.events.length, expected_payload_sha256: 'a'.repeat(64),
    payload_hash_format: PAYLOAD_HASH_FORMAT })
  await f.handle.dispose()
  const realFetch = globalThis.fetch, recoveryStatuses = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options)
    if (String(url).endsWith('/recovery-attempt')) recoveryStatuses.push(response.status)
    return response
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = await f.ctx.agents.resume({ resumeSessionId: f.agent.id, agentOptions: { provider: 'forbidden', model: 'none' } })
    try {
      assert.equal(reopened.agent.requestsPaused, true)
      assert.equal((await liveGate(f)).pause.operation_id, id)
      assert.equal(await resolution(f, id), null)
      assert.equal((await markers(f.ctx, reopened.agent)).length, 0)
    } finally { await reopened.dispose() }
  }
  assert.deepEqual(recoveryStatuses, [204, 409])
})

test('a newly archived native turn can trigger retirement with its independently matched inbox copy', {
  skip: requiresWriter,
}, async t => {
  const f = await fixture(t, { persisted: true, execute: true, modelHandler: async function* () {
    yield { type: 'text-delta', index: 0, text: 'SYNTHETIC_NATIVE_TURN_DONE' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  const firstNewSeq = f.agent.session.seq
  f.agent.followup(createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'SYNTHETIC_NATIVE_TURN_INPUT' }] }))
  await f.agent.whenIdle()
  const snapshot = await f.ctx.sessionQuery.readSession(f.agent.id)
  const added = snapshot.events.slice(firstNewSeq)
  const start = added.findIndex(event => event.type === 'turn/start')
  assert.equal(added[0].type, 'agent/inbox/spliced')
  const stream = await api(`${f.base}/streams/${f.agent.id}`)
  const receipt = await api(`${f.base}/streams/${f.agent.id}/turns`, 'POST', {
    project_revision: f.owner.updated_at, expected_previous_end_seq: stream.last_end_seq,
    expected_current_event_id: stream.current_event.id, expected_event_updated_at: stream.current_event.updated_at,
    source_header: snapshot.session, events: added.slice(start),
    analysis: { action: 'switch', reason: 'A new synthetic task', title: 'Native turn', event_type: 'work', summary },
  })
  f.scheduler.notify({ ...f.notice, eventId: receipt.sealed_event_id })
  await f.scheduler.tick()
  assert.equal(f.reports.at(-1)?.state, 'committed', JSON.stringify({ reports: f.reports,
    blockers: f.published.at(-1)?.report.blockers, addedTypes: added.map(event => event.type) }))
  assert.equal((await markers(f.ctx, f.agent)).length, 1)
  assert.equal((await liveGate(f)).pause, null)
})

test('ten-step task sees reduced native requests and reads the archived detail only when needed', {
  skip: requiresWriter, timeout: 35000,
}, async t => {
  const oldDetail = 'OLD_DEBUG_DETAIL: tenant scope evidence', chat = 'SYNTHETIC_UNRELATED_CHAT',
    current = 'CURRENT_TASK: continue current work', required = 'PROJECT_CONSTRAINT: keep Python and SQLite'
  const requests = [], readModes = []
  const chatText = (chat + '\n').repeat(110)
  const stepEight = 'STEP 8: Recover the original debugging finding.'
  const describe = request => {
    const text = JSON.stringify(request.messages)
    return { detail: text.includes(oldDetail), summary: text.includes('Synthetic debug history'),
      chat: text.includes(chat), current: text.includes(current), required: text.includes(required),
      request_bytes: Buffer.byteLength(text) }
  }
  const send = async (agent, text) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }
  let baselineRequest
  const baseline = await fixture(t, { eventCount: 7, secondQuestionText: chatText, modelHandler: async function* (request) {
    baselineRequest = describe(request)
    yield { type: 'text-delta', index: 0, text: 'SYNTHETIC_BASELINE' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  await send(baseline.agent, stepEight)
  assert.ok(baselineRequest.detail && baselineRequest.chat && baselineRequest.current && baselineRequest.required)
  const f = await fixture(t, { persisted: true, execute: true, wireScheduler: false, eventCount: 7, usageAudit: true,
    secondQuestionText: chatText,
    modelHandler: async function* (request, call) {
      const observed = describe(request)
      requests.push(observed)
      const previous = [...request.messages].reverse().find(message => message.role === 'tool'
        && message.toolCallId.startsWith('s5-recall-'))
      const page = previous ? JSON.parse(previous.content[0].text) : null
      let read
      if (call === 1) {
        const reference = request.messages.find(message => message.source?.kind === SOURCE_KIND)
        read = { event_id: JSON.parse(reference.content[0].text).event_id, mode: 'summary' }
      } else if (page?.data?.format === 'summary_json') {
        read = { event_id: page.data.event_id, mode: 'source' }
      } else if (!observed.detail) {
        read = page?.data?.next
      }
      if (read && readModes.length < 6) {
        readModes.push(read.mode)
        const block = { type: 'tool-call', id: 's5-recall-' + call, name: 'memory_read', arguments: JSON.stringify(read) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const answer = page?.data?.text?.includes(oldDetail)
        ? 'Use tenant scope after verifying the current code.' : 'Required archived evidence was unavailable.'
      yield { type: 'text-delta', index: 0, text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const reports = []
  f.ctx.on('memoryhub/history-preview', value => reports.push(value.report))
  const plugin = f.ctx.plugin(PreviewPlugin, { ...f.config, execute: true, intervalMs: 100 })
  await plugin.await()
  const before = JSON.stringify(f.agent.session.deriveMessages())
  assert.ok(before.includes(oldDetail) && before.includes(chat))
  f.ctx.emit('memoryhub/turn-archived', { projectId: f.owner.id, sessionId: f.agent.id,
    endSeq: f.receipts.at(-1).end_seq, sealedEventId: f.notice.eventId })
  await until(() => reports.length >= 2, 8000)
  await f.agent.whenIdle()
  await plugin.dispose()
  await f.agent.runMaintenance(async signal => {
    const source = await collectInput(f.ctx, f.config, f.agent, f.notice, signal)
    const settled = await withCommittedCheckpoints(source, { ...f.config, sessionId: f.agent.id, signal })
    assert.equal(preflightHistoryExit(settled.input, settled.preflightOptions).status, 'blocked')
  })
  const applied = await markers(f.ctx, f.agent)
  assert.deepEqual(applied.map(event => event.data.source.event_id), f.receipts.slice(0, 2).map(row => row.event_id))
  assert.equal((await liveGate(f)).pause, null)
  const after = JSON.stringify(f.agent.session.deriveMessages())
  assert.ok(Buffer.byteLength(after) < Buffer.byteLength(before))
  assert.ok(after.includes('Event 6 reply'))
  for (const question of [stepEight, 'STEP 9: State the verification boundary.',
    'STEP 10: Confirm the planned continuation.']) {
    await send(f.agent, question)
  }
  assert.deepEqual(readModes, ['summary', 'source', 'source', 'source'])
  assert.equal(requests.length, 7)
  assert.equal(requests[0].detail, false)
  assert.equal(requests[0].summary, false)
  assert.ok(requests[0].request_bytes < baselineRequest.request_bytes)
  assert.ok(requests.every(request => !request.chat && request.current && request.required), JSON.stringify(requests))
  assert.equal(requests[1].summary, true)
  assert.equal(requests.findIndex(request => request.detail), 4)
  assert.ok(JSON.stringify(f.agent.session.deriveMessages()).includes('Use tenant scope after verifying the current code.'))
  const disk = await f.ctx.sessionQuery.readSession(f.agent.id)
  assert.equal(disk.events.filter(event => event.type === 'turn/end').length, 10)
  assert.ok(JSON.stringify(disk.events).includes(chat))
  const debugUsage = await api(`${f.base}/events/${f.receipts[0].event_id}/usage`)
  const chatUsage = await api(`${f.base}/events/${f.receipts[1].event_id}/usage`)
  assert.equal(debugUsage.counts.summary_read, 1)
  assert.equal(debugUsage.submitted_counts.summary_read, 1)
  assert.ok(debugUsage.counts.source_read >= 1)
  assert.equal(debugUsage.submitted_counts.source_read, debugUsage.counts.source_read)
  assert.equal(debugUsage.counts.checkpoint_reference, 1)
  assert.deepEqual(chatUsage.counts, { checkpoint_reference: 1 })
  assert.ok(!JSON.stringify(debugUsage).includes(oldDetail))
  writeFileSync(join(state, 's5-ten-step.json'), JSON.stringify({ synthetic: true, paid_model_requests: 0,
    retired_events: applied.map(event => event.data.source.event_id), baseline_request: baselineRequest, requests,
    before_visible_bytes: Buffer.byteLength(before), after_visible_bytes: Buffer.byteLength(after) }, null, 2), { flag: 'wx' })
})
