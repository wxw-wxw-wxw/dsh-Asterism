import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as nextTick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'

const message = label => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: label }] })
const fault = { kind: 'hook', reason: 'SYNTHETIC_GATE_FAULT' }

/** Real native driver and inbox, but a deterministic local stream instead of a model/provider. */
async function fixture(run) {
  const ctx = new Context(), releases = [], events = [], claimed = [], errors = [], observations = {}
  let handle, modelEntries = 0, streamEntries = 0
  const deferred = () => {
    const pending = Promise.withResolvers()
    releases.push(pending.resolve)
    return pending
  }
  ctx.provide('llm', { prepareCall(config) {
    modelEntries++
    return { config, adapterDefaults: {}, async *stream() {
      streamEntries++
      yield { type: 'text-delta', index: 0, text: 'SYNTHETIC_OFFLINE_REPLY' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  try {
    await ctx.plugin(SessionStore).await()
    await ctx.plugin(SessionProjectionRegistry).await()
    await ctx.plugin(AgentRegistry).await()
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
    await ctx.plugin(ToolsService).await()
    await ctx.plugin(NativeToolExecutor).await()
    await ctx.plugin(AgentLoop, { agents: [] }).await()
    ctx.on('agent/error', ({ error }) => errors.push(error.message))
    ctx.on('agent/inbox/claimed', ({ message, turn }) => claimed.push({ messageId: message.id, turn }))
    // Persist only identities/positions in probe evidence, never prompt text or model configuration.
    ctx.on('session/event', (_session, event) => events.push({ type: event.type, seq: event.seq,
      ...(event.surfaceOp === undefined ? {} : { surface_op: event.surfaceOp }),
      ...(event.type === 'user/message' ? { messageId: event.data.id } : {}),
      ...(event.type === 'turn/end' ? { reason: event.data.reason?.kind } : {}) }))
    handle = await ctx.agents.create({ sessionId: 'request-gate-probe-' + randomUUID(),
      meta: { cwd: fileURLToPath(new URL('../test-workspace/', import.meta.url)) },
      agentOptions: { provider: 'offline-fixture', model: 'deterministic-stream' } })
    const agent = handle.agent
    await run({ ctx, agent, deferred, events, claimed, observations,
      modelEntries: () => modelEntries, streamEntries: () => streamEntries })
    await agent.whenIdle()
    assert.deepEqual(errors, [])
    assert.ok(!events.some(event => event.surface_op?.op === 'replace'))
    return { observations, events, claimed, offline_prepare_entries: modelEntries,
      offline_stream_entries: streamEntries, actual_model_requests: 0, history_replacements: 0, synthetic_only: true }
  } finally {
    for (const release of releases) release()
    await handle?.dispose()
    await ctx.fiber.dispose()
  }
}

const pendingIds = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(item => item.id)
const admittedIds = f => f.events.filter(event => event.type === 'user/message').map(event => event.messageId)
function onceEach(f, messages) {
  const ids = messages.map(item => item.id)
  assert.deepEqual([...admittedIds(f)].sort(), [...ids].sort())
  assert.deepEqual(f.claimed.map(item => item.messageId).sort(), [...ids].sort())
  assert.deepEqual(pendingIds(f.agent), [])
}

/** Boundary observations only. None of these candidate techniques is installed as a production gate. */
export const requestGateProbes = [
  { id: 'Q1', name: 'reject consumes the claimed batch without admitting it', run: () => fixture(async f => {
    const hold = f.deferred(), first = message('SYNTHETIC_FIRST'), steering = message('SYNTHETIC_STEER'), later = message('SYNTHETIC_LATER')
    f.agent.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }))
    const maintenance = f.agent.runMaintenance(() => hold.promise)
    f.agent.followup(first); f.agent.steer(steering); f.agent.followup(later)
    hold.resolve(); await maintenance; await f.agent.whenIdle()
    assert.deepEqual(f.claimed.map(item => item.messageId), [steering.id, first.id])
    assert.deepEqual(admittedIds(f), [])
    assert.deepEqual(pendingIds(f.agent), [later.id])
    assert.equal(f.modelEntries(), 0)
    assert.ok(f.events.some(event => event.type === 'turn/end' && event.reason === 'blocked'))
    Object.assign(f.observations, { claimed_input: 'not_pending_not_admitted', later_input: 'retained', pause_safe: false })
  }) },
  { id: 'Q2', name: 'waiting pre-step forwards each input once on normal release', run: () => fixture(async f => {
    const hold = f.deferred(), reached = f.deferred(), first = message('SYNTHETIC_FIRST'), later = message('SYNTHETIC_LATER'),
      steering = message('SYNTHETIC_STEER'), context = message('SYNTHETIC_INJECT')
    let waited = false
    f.agent.ctx.on('agent/pre-step', async (_payload, next) => {
      if (!waited) { waited = true; reached.resolve(); await hold.promise }
      return next()
    })
    f.agent.followup(first); await reached.promise
    f.agent.followup(later); f.agent.steer(steering); f.agent.inject(context)
    await nextTick()
    assert.equal(f.modelEntries(), 0)
    assert.ok(!pendingIds(f.agent).includes(first.id))
    hold.resolve(); await f.agent.whenIdle()
    onceEach(f, [first, later, steering, context])
    assert.equal(f.streamEntries(), 3)
    Object.assign(f.observations, { normal_release: 'each_input_claimed_and_admitted_once', waiting_input: 'already_claimed', offline_streams: 3 })
  }) },
  { id: 'Q3', name: 'keepInbox cancellation cannot restore input claimed by a waiting step', run: () => fixture(async f => {
    const hold = f.deferred(), reached = f.deferred(), first = message('SYNTHETIC_FIRST'), later = message('SYNTHETIC_LATER')
    f.agent.ctx.on('agent/pre-step', async ({ signal }, next) => {
      const release = () => hold.resolve()
      signal.addEventListener('abort', release, { once: true })
      try { reached.resolve(); await hold.promise; return await next() }
      finally { signal.removeEventListener('abort', release) }
    })
    f.agent.followup(first); await reached.promise
    f.agent.followup(later)
    f.agent.cancel(fault, { keepInbox: true })
    await f.agent.whenIdle()
    assert.deepEqual(pendingIds(f.agent), [later.id])
    assert.deepEqual(admittedIds(f), [])
    assert.deepEqual(f.claimed.map(item => item.messageId), [first.id])
    assert.equal(f.modelEntries(), 0)
    Object.assign(f.observations, { unclaimed: 'retained', claimed: 'not_restored', pause_safe: false })
  }) },
  { id: 'Q4', name: 'status cancellation retains input but removing it does not wake the queue', run: () => fixture(async f => {
    let paused = true
    f.agent.ctx.on('agent/status', ({ status }) => {
      if (paused && status === 'running') f.agent.cancel(fault, { keepInbox: true })
    })
    const first = message('SYNTHETIC_FIRST'), steering = message('SYNTHETIC_STEER'), wake = message('SYNTHETIC_REAL_NEW_INPUT')
    f.agent.followup(first); await f.agent.whenIdle()
    f.agent.steer(steering); await f.agent.whenIdle()
    assert.equal(f.claimed.length, 0)
    assert.equal(f.modelEntries(), 0)
    assert.deepEqual(pendingIds(f.agent), [steering.id, first.id])
    paused = false
    await nextTick(); await f.agent.whenIdle()
    assert.equal(f.modelEntries(), 0)
    assert.deepEqual(pendingIds(f.agent), [steering.id, first.id])
    f.agent.followup(wake); await f.agent.whenIdle()
    onceEach(f, [first, steering, wake])
    Object.assign(f.observations, { claim_before_cancel: false, clearing_guard: 'does_not_wake', new_real_input: 'wakes_retained_queue_once' })
  }) },
  { id: 'Q5', name: 'failed maintenance releases queued input into the offline stream', run: () => fixture(async f => {
    const hold = f.deferred(), first = message('SYNTHETIC_FIRST'), failure = new Error('SYNTHETIC_UNCERTAIN_COMMIT')
    const task = f.agent.runMaintenance(async () => { await hold.promise; throw failure })
    const rejected = assert.rejects(task, error => error === failure)
    f.agent.followup(first)
    assert.equal(f.modelEntries(), 0)
    hold.resolve(); await rejected; await f.agent.whenIdle()
    onceEach(f, [first])
    assert.equal(f.streamEntries(), 1)
    Object.assign(f.observations, { maintenance_failure: 'does_not_keep_requests_paused', offline_streams: 1 })
  }) },
  { id: 'Q6', name: 'unregistering an active waiting listener does not contain its continuation', run: () => fixture(async f => {
    const hold = f.deferred(), reached = f.deferred(), first = message('SYNTHETIC_FIRST'), later = message('SYNTHETIC_LATER')
    const unregister = f.agent.ctx.on('agent/pre-step', async (_payload, next) => {
      reached.resolve(); await hold.promise; return next()
    })
    f.agent.followup(first); await reached.promise
    unregister(); await nextTick()
    assert.equal(f.modelEntries(), 0)
    hold.resolve(); await f.agent.whenIdle()
    f.agent.followup(later); await f.agent.whenIdle()
    onceEach(f, [first, later])
    assert.equal(f.streamEntries(), 2)
    Object.assign(f.observations, { unregister: 'does_not_settle_inflight_listener', release_after_unregister: 'continues_request', offline_streams: 2 })
  }) },
]
