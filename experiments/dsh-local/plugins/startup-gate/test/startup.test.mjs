import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import test from 'node:test'
import { patchRuntime } from '../../../native-patches/request-pause.mjs'
import * as Gate from '../src/index.mjs'

const states = new Set(patchRuntime().targets.map(target => target.state))
assert.equal(states.size, 1, 'Finish applying or reverting the native pause patch before testing')
const skip = states.has('original') ? 'Requires the optional native request-pause patch' : false
const check = (name, run) => test(name, { timeout: 15000, skip }, run)
const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const options = { provider: 'offline-fixture', model: 'deterministic-stream' }

function directories() {
  const root = fileURLToPath(new URL(`../../../.state/startup-gate-test-${randomUUID()}/`, import.meta.url))
  const outside = join(root, 'outside'), workspace = join(root, 'workspace')
  mkdirSync(outside, { recursive: true }); mkdirSync(workspace)
  return { workspace, outside, persistence: join(root, 'sessions') }
}

async function runtime(t, paths, persisted = false) {
  const ctx = new Context(), handles = [], claimed = []
  let modelEntries = 0, starts = 0, current, closed
  const stop = () => closed ??= (async () => {
    for (const handle of handles.reverse()) await handle.dispose()
    await ctx.fiber.dispose()
  })()
  t.after(stop)
  ctx.provide('workingDirectory', { get: session => current ?? session.header.cwd })
  ctx.provide('llm', { prepareCall(config) {
    modelEntries++
    return { config, adapterDefaults: {}, async *stream() {
      yield { type: 'text-delta', index: 0, text: 'SYNTHETIC_OK' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry]) await ctx.plugin(plugin).await()
  if (persisted) await ctx.plugin(Persistence, { root: paths.persistence, compression: 'none' }).await()
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
  for (const plugin of [Tools, Executor]) await ctx.plugin(plugin).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  ctx.on('agent/inbox/claimed', ({ message: item }) => claimed.push(item.id))
  ctx.on('session/event', (_session, event) => { if (event.type === 'turn/start') starts++ })
  async function own(promise) { const handle = await promise; handles.push(handle); return handle.agent }
  return { ctx, claimed, stop, move: path => { current = path }, counts: () => [starts, modelEntries],
    create: (sessionId, meta = {}) => own(ctx.agents.create({ sessionId, meta: { cwd: paths.workspace, ...meta }, agentOptions: options })),
    resume: resumeSessionId => own(ctx.agents.resume({ resumeSessionId, agentOptions: options })) }
}

function backend(t, paths, sessionId, reply = () => null, ownerOverrides = {}) {
  const config = { projectId: randomUUID(), rootPath: paths.workspace }
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url.pathname, url.searchParams.get('session_id'), options.method, options.redirect, options.cache])
    if (url.pathname === `/projects/${config.projectId}`) {
      return Response.json({ id: config.projectId, root_path: paths.workspace, capture_enabled: false, ...ownerOverrides })
    }
    assert.equal(url.pathname, `/projects/${config.projectId}/operations/request-gate`)
    const value = await reply(options.signal, config)
    return value instanceof Response ? value : Response.json({ project_id: config.projectId, session_id: sessionId, pause: value })
  })
  return { config, requests }
}

async function install(f, config) {
  const registration = f.ctx.plugin(Gate, config)
  await registration.await()
  assert.equal(f.ctx.get('memoryhubStartupGate'), true)
  return registration
}

function queueOnOpening(f, input, method = 'followup') {
  let entered
  const unregister = f.ctx.on('agent/created', ({ agent }) => { entered = agent; agent[method](input) })
  return { unregister, current: () => entered }
}

check('awaited startup lookup delays turn start and admits a queued input once when clear', async t => {
  const requested = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => { release.resolve() })
  const paths = directories(), f = await runtime(t, paths), sessionId = 'synthetic-清洁 / session'
  const { config, requests } = backend(t, paths, sessionId, async () => { requested.resolve(); await release.promise; return null })
  const input = message('QUEUED_BEFORE_LOOKUP'), pending = queueOnOpening(f, input)
  await install(f, config)
  const opening = f.create(sessionId)
  await requested.promise
  assert.deepEqual(f.counts(), [0, 0])
  assert.deepEqual(f.claimed, [])
  assert.deepEqual(pending.current().inbox.nextTurn.map(item => item.id), [input.id])
  release.resolve()
  const agent = await opening; await agent.whenIdle()
  assert.deepEqual(f.counts(), [1, 1]); assert.deepEqual(f.claimed, [input.id])
  assert.deepEqual(requests.map(row => row.slice(1)), [[null, 'GET', 'error', 'no-store'], [sessionId, 'GET', 'error', 'no-store']])
})

check('a clean startup leaves inject-only input dormant', async t => {
  const paths = directories(), f = await runtime(t, paths), sessionId = randomUUID()
  const { config } = backend(t, paths, sessionId)
  const input = message('DORMANT_INJECTION')
  queueOnOpening(f, input, 'inject')
  await install(f, config)
  const agent = await f.create(sessionId); await agent.whenIdle()
  assert.deepEqual(f.counts(), [0, 0]); assert.deepEqual(f.claimed, [])
  assert.deepEqual(agent.inbox.nextStep.map(item => item.id), [input.id])
})

check('a persisted pause guards resumed JSONL input even with recording off and after plugin unload', async t => {
  const paths = directories(), sessionId = randomUUID(), old = await runtime(t, paths, true)
  const stored = message('JSONL_QUEUED_INPUT'), next = message('QUEUED_ON_RESUME')
  const previous = await old.create(sessionId)
  previous.pauseRequests('fixture_hold'); previous.followup(stored)
  await old.stop()
  assert.deepEqual(old.counts(), [0, 0])
  const f = await runtime(t, paths, true)
  const { config } = backend(t, paths, sessionId, (_signal, config) => ({ project_id: config.projectId,
    session_id: sessionId, operation_id: randomUUID(), reason_code: 'replacement_unresolved', created_at: '2026-11-09T00:00:00Z' }))
  queueOnOpening(f, next)
  const plugin = await install(f, config)
  const agent = await f.resume(sessionId)
  await plugin.dispose()
  const after = message('AFTER_PLUGIN_UNLOAD'); agent.followup(after); await agent.whenIdle()
  assert.equal(agent.requestsPaused, true)
  assert.deepEqual(agent.requestPauseReasons, ['replacement_unresolved'])
  assert.deepEqual(agent.inbox.nextTurn.map(item => item.id), [stored.id, next.id, after.id])
  assert.deepEqual(f.counts(), [0, 0]); assert.deepEqual(f.claimed, [])
})

for (const [name, reply] of [
  ['a backend error', () => new Response('PRIVATE_SYNTHETIC_BODY', { status: 503 })],
  ['a wrong session', (_signal, config) => Response.json({ project_id: config.projectId, session_id: 'wrong', pause: null })],
  ['an absent pause field', (_signal, config, sessionId) => Response.json({ project_id: config.projectId, session_id: sessionId })],
  ['a wrong operation scope', (_signal, config, sessionId) => ({ project_id: randomUUID(), session_id: sessionId,
    operation_id: randomUUID(), reason_code: 'replacement_unresolved', created_at: '2026-11-09T00:00:00Z' })],
  ['an unknown reason', (_signal, config, sessionId) => ({ project_id: config.projectId, session_id: sessionId,
    operation_id: randomUUID(), reason_code: 'unknown', created_at: '2026-11-09T00:00:00Z' })],
  ['an oversized response', () => Response.json('a'.repeat(8193))],
  ['a timeout', async signal => { await delay(5000, undefined, { signal }); return null }],
]) check(`startup fails closed on ${name}`, async t => {
  const paths = directories(), f = await runtime(t, paths), sessionId = randomUUID()
  const { config } = backend(t, paths, sessionId, (signal, config) => reply(signal, config, sessionId))
  queueOnOpening(f, message('INPUT_THAT_MUST_NOT_BE_CLAIMED'))
  await install(f, { ...config, timeoutMs: name === 'a timeout' ? 100 : 2000 })
  await assert.rejects(f.create(sessionId), { message: /could not verify this session/ })
  assert.equal(f.ctx.agents.get(sessionId), undefined)
  assert.deepEqual(f.counts(), [0, 0]); assert.deepEqual(f.claimed, [])
})

check('another project and subagents do not query this project; conflicting roots block', async t => {
  const paths = directories(), f = await runtime(t, paths), sessionId = randomUUID()
  const { config, requests } = backend(t, paths, sessionId)
  await install(f, config)
  const other = await f.create(randomUUID(), { cwd: paths.outside })
  const child = await f.create(randomUUID(), { origin: 'subagent' })
  assert.equal(other.requestsPaused, false); assert.equal(child.requestsPaused, false)
  f.move(paths.outside)
  await assert.rejects(f.create(sessionId), /could not verify/)
  assert.deepEqual(requests, [[`/projects/${config.projectId}`, null, 'GET', 'error', 'no-store']])
})

check('project binding mismatch prevents readiness before any session lookup', async t => {
  const paths = directories(), f = await runtime(t, paths), sessionId = randomUUID()
  const { config, requests } = backend(t, paths, sessionId, undefined, { root_path: paths.outside })
  await assert.rejects(Gate.apply(f.ctx, config), /could not verify the configured project and directory/)
  assert.equal(f.ctx.get('memoryhubStartupGate'), undefined)
  assert.equal(requests.length, 1)
})

for (const change of ['unload', 'directory move']) check(`startup cannot accept a stale result after ${change}`, async t => {
  const requested = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => { release.resolve() })
  const paths = directories(), f = await runtime(t, paths), sessionId = randomUUID()
  const { config } = backend(t, paths, sessionId, async () => { requested.resolve(); await release.promise; return null })
  const plugin = await install(f, config)
  const opening = assert.rejects(f.create(sessionId), /could not verify/)
  await requested.promise
  if (change === 'unload') await plugin.dispose()
  else f.move(paths.outside)
  release.resolve(); await opening
  assert.deepEqual(f.counts(), [0, 0])
})

check('failed startup preserves durable input for a later safe reopen', async t => {
  const paths = directories(), f = await runtime(t, paths, true), sessionId = randomUUID()
  // Save a pending input with native storage, then reopen under a real initialization listener.
  const old = await f.ctx.agents.create({ sessionId, meta: { cwd: paths.workspace }, agentOptions: options })
  t.after(() => old.dispose())
  const first = message('PRESERVED_AFTER_FAILURE')
  old.agent.pauseRequests('fixture_hold'); old.agent.followup(first)
  await old.dispose()
  let available = false
  const { config } = backend(t, paths, sessionId, () => available ? null : new Response('', { status: 503 }))
  await install(f, config)
  await assert.rejects(f.resume(sessionId), /could not verify/)
  assert.deepEqual(f.counts(), [0, 0]); assert.deepEqual(f.claimed, [])
  available = true
  const agent = await f.resume(sessionId), wake = message('EXPLICIT_WAKE')
  assert.deepEqual(agent.inbox.nextTurn.map(item => item.id), [first.id])
  agent.followup(wake); await agent.whenIdle()
  assert.deepEqual(f.claimed, [first.id, wake.id])
  assert.deepEqual(f.counts(), [2, 2])
})
