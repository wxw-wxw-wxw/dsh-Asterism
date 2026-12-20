import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { setImmediate as nextTick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'

const message = label => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: label }] })
const fault = { kind: 'hook', reason: 'SYNTHETIC_FAULT' }

/** Patched native runtime, deterministic local model stream, optional real synthetic JSONL persistence. */
async function fixture(run, persisted = false) {
  const ctx = new Context(), handles = [], pauses = [], releases = [], events = [], claimed = [], errors = [], observations = {}
  let modelEntries = 0
  const directory = fileURLToPath(new URL('../.state/request-pause-persistence-' + randomUUID() + '/', import.meta.url))
  const deferred = () => {
    const pending = Promise.withResolvers(); releases.push(pending.resolve); return pending
  }
  ctx.provide('llm', { prepareCall(config) {
    modelEntries++
    return { config, adapterDefaults: {}, async *stream() {
      yield { type: 'text-delta', index: 0, text: 'SYNTHETIC_LOCAL_REPLY' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  try {
    await ctx.plugin(SessionStore).await()
    await ctx.plugin(SessionProjectionRegistry).await()
    await ctx.plugin(AgentRegistry).await()
    if (persisted) { mkdirSync(directory); await ctx.plugin(Persistence, { root: directory, compression: 'none' }).await() }
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
    await ctx.plugin(ToolsService).await()
    await ctx.plugin(NativeToolExecutor).await()
    await ctx.plugin(AgentLoop, { agents: [] }).await()
    ctx.on('agent/error', ({ error }) => errors.push(error.message))
    ctx.on('agent/inbox/claimed', ({ agent, message }) => claimed.push({ agentId: agent.id, messageId: message.id }))
    ctx.on('session/event', (session, event) => events.push({ agentId: session.id, type: event.type, seq: event.seq,
      ...(event.surfaceOp === undefined ? {} : { surface_op: event.surfaceOp }),
      ...(event.type === 'user/message' ? { messageId: event.data.id } : {}) }))
    const options = { provider: 'offline-fixture', model: 'deterministic-stream' }
    const create = async () => {
      const handle = await ctx.agents.create({ sessionId: 'request-pause-' + randomUUID(),
        meta: { cwd: fileURLToPath(new URL('../test-workspace/', import.meta.url)) }, agentOptions: options })
      handles.push(handle); return handle
    }
    const handle = await create(), agent = handle.agent
    assert.equal(typeof agent.pauseRequests, 'function', 'Apply the reviewed request-pause patch before running this suite')
    const pause = (code = 'uncertain_commit', current = agent) => {
      const capability = current.pauseRequests(code); pauses.push(capability); return capability
    }
    const f = { ctx, agent, handle, create, pause, deferred, events, claimed, observations,
      modelEntries: () => modelEntries, resume: async id => {
        const resumed = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
        handles.push(resumed); return resumed
      } }
    await run(f)
    for (const current of ctx.agents.list()) await current.whenIdle()
    assert.deepEqual(errors, [])
    assert.ok(!events.some(event => event.surface_op?.op === 'replace'))
    return { observations, events, claimed, offline_prepare_entries: modelEntries, actual_model_requests: 0,
      history_replacements: 0, synthetic_only: true, real_jsonl: persisted }
  } finally {
    for (const release of releases) release()
    // Stop held Agents first so cleanup never accidentally resumes synthetic work under an unresolved hold.
    for (const handle of handles.reverse()) await handle.dispose()
    for (const capability of pauses) capability.release()
    await ctx.fiber.dispose()
  }
}

const pendingIds = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(item => item.id)
const admitted = f => f.events.filter(event => event.type === 'user/message').map(event => event.messageId)
function onceEach(f, messages) {
  const ids = messages.map(item => item.id).sort()
  assert.deepEqual(admitted(f).sort(), ids)
  assert.deepEqual(f.claimed.map(item => item.messageId).sort(), ids)
}
async function parked(f, messages) {
  await nextTick(); await f.agent.whenIdle()
  assert.equal(f.modelEntries(), 0)
  assert.equal(f.claimed.length, 0)
  assert.equal(f.events.filter(event => event.type === 'turn/start').length, 0)
  assert.deepEqual(pendingIds(f.agent).sort(), messages.map(item => item.id).sort())
}

export const requestPauseProbes = [
  { id: 'L1', name: 'pause preserves all native input and last release processes original IDs once', run: () => fixture(async f => {
    const capability = f.pause(), before = f.agent.requestPauseReasons
    assert.equal(f.agent.requestsPaused, true)
    assert.deepEqual(before, ['uncertain_commit'])
    assert.throws(() => before.push('untrusted'), TypeError)
    const first = message('FIRST'), later = message('LATER'), steering = message('STEER'), context = message('INJECT')
    f.agent.followup(first); f.agent.followup(later); f.agent.steer(steering); f.agent.inject(context)
    await parked(f, [first, later, steering, context])
    assert.equal(f.agent.status, 'idle')
    assert.equal(capability.release(), true)
    assert.equal(capability.release(), false)
    await f.agent.whenIdle()
    onceEach(f, [first, later, steering, context])
    assert.deepEqual(admitted(f), [steering.id, context.id, first.id, later.id])
    assert.deepEqual(before, ['uncertain_commit'])
    assert.deepEqual(f.agent.requestPauseReasons, [])
    Object.assign(f.observations, { paused_claims: 0, normal_order: true, fabricated_wake_messages: 0, each_input_once: true })
  }) },
  { id: 'L2', name: 'multiple capabilities and repeated release cannot unblock another owner', run: () => fixture(async f => {
    const first = f.pause('commit_pending'), second = f.pause('manual_review'), input = message('FIRST')
    f.agent.followup(input)
    first.release(); assert.equal(first.release(), false)
    assert.deepEqual(f.agent.requestPauseReasons, ['manual_review'])
    await parked(f, [input])
    second.release(); await f.agent.whenIdle()
    onceEach(f, [input])
    Object.assign(f.observations, { another_hold_preserved: true, repeated_release_no_effect: true })
  }) },
  { id: 'L3', name: 'maintenance failure leaves the independent pause active', run: () => fixture(async f => {
    const hold = f.deferred(), input = message('FIRST'), failure = new Error('SYNTHETIC_COMMIT_UNKNOWN')
    let capability
    const task = f.agent.runMaintenance(async () => { capability = f.pause(); await hold.promise; throw failure })
    const rejected = assert.rejects(task, error => error === failure)
    f.agent.followup(input); hold.resolve(); await rejected
    await parked(f, [input])
    capability.release(); await f.agent.whenIdle(); onceEach(f, [input])
    Object.assign(f.observations, { maintenance_rejected: true, remains_paused: true, each_input_once: true })
  }) },
  ...['success', 'keepInbox cancellation'].map((kind, index) => ({ id: 'L' + (4 + index),
    name: 'maintenance ' + kind + ' does not clear the pause', run: () => fixture(async f => {
      const hold = f.deferred(), input = message('FIRST'); let capability
      const task = f.agent.runMaintenance(async () => { capability = f.pause(); await hold.promise })
      f.agent.followup(input)
      if (index) f.agent.cancel(fault, { keepInbox: true })
      hold.resolve(); await task; await parked(f, [input])
      capability.release(); await f.agent.whenIdle(); onceEach(f, [input])
      Object.assign(f.observations, { maintenance: kind, pause_survived: true, each_input_once: true })
    }) })),
  { id: 'L6', name: 'release inside maintenance waits for the native maintenance boundary', run: () => fixture(async f => {
    const release = f.deferred(), released = f.deferred(), finish = f.deferred(), input = message('FIRST')
    const task = f.agent.runMaintenance(async () => {
      const capability = f.pause(); await release.promise; capability.release(); released.resolve(); await finish.promise
    })
    f.agent.followup(input); release.resolve(); await released.promise; await nextTick()
    assert.equal(f.modelEntries(), 0); assert.equal(f.claimed.length, 0)
    finish.resolve(); await task; await f.agent.whenIdle(); onceEach(f, [input])
    Object.assign(f.observations, { release_does_not_bypass_maintenance: true })
  }) },
  { id: 'L7', name: 'explicit release drives inject-only pending input and empty release creates no turn', run: () => fixture(async f => {
    f.pause().release(); await f.agent.whenIdle()
    assert.equal(f.events.filter(event => event.type === 'turn/start').length, 0)
    const capability = f.pause(), input = message('INJECT_ONLY')
    f.agent.inject(input); await parked(f, [input])
    capability.release(); await f.agent.whenIdle(); onceEach(f, [input])
    Object.assign(f.observations, { release_is_explicit_wake: true, empty_release_turns: 0 })
  }) },
  { id: 'L8', name: 'running acquisition and invalid reason codes are rejected without changing input', run: () => fixture(async f => {
    for (const code of ['', 'has spaces', 'x'.repeat(65), null]) assert.throws(() => f.agent.pauseRequests(code), /reason code/)
    const hold = f.deferred(), reached = f.deferred(), input = message('FIRST')
    f.agent.ctx.on('agent/pre-step', async (_payload, next) => { reached.resolve(); await hold.promise; return next() })
    f.agent.followup(input); await reached.promise
    assert.throws(() => f.agent.pauseRequests('too_late'), /driving/)
    assert.equal(f.agent.requestsPaused, false)
    hold.resolve(); await f.agent.whenIdle(); onceEach(f, [input])
    Object.assign(f.observations, { active_request_not_retroactively_paused: true, invalid_reason_rejected: true })
  }) },
  { id: 'L9', name: 'explicit user cancel clears input but never releases the hold', run: () => fixture(async f => {
    const capability = f.pause(), input = message('USER_CANCELLED')
    f.agent.followup(input); f.agent.cancel({ kind: 'user' })
    await parked(f, [])
    assert.equal(f.agent.requestsPaused, true)
    capability.release(); await f.agent.whenIdle()
    assert.equal(f.modelEntries(), 0); assert.deepEqual(admitted(f), [])
    Object.assign(f.observations, { user_cancel_respected: true, cancelled_input_not_restored: true })
  }) },
  { id: 'L10', name: 'plugin unload cannot implicitly release its capability', run: () => fixture(async f => {
    let capability
    function owner() { capability = f.pause() }
    const plugin = f.ctx.plugin(owner); await plugin.await()
    const input = message('FIRST'); f.agent.followup(input)
    await plugin.dispose(); await parked(f, [input])
    assert.equal(f.agent.requestsPaused, true)
    capability.release(); await f.agent.whenIdle(); onceEach(f, [input])
    Object.assign(f.observations, { plugin_unload: 'keeps_pause', explicit_owner_release: true })
  }) },
  { id: 'L11', name: 'paused teardown preserves real JSONL inbox and old handles cannot wake a resumed Agent', run: () => fixture(async f => {
    const old = f.agent, capability = f.pause(), first = message('FIRST'), steering = message('STEER')
    old.followup(first); old.steer(steering); await parked(f, [first, steering])
    assert.equal(await f.ctx.sessions.flush(old.session), true)
    await f.handle.dispose()
    assert.equal(f.ctx.agents.get(old.id), undefined)
    assert.throws(() => old.pauseRequests('stale'), /detached/)
    const reader = await f.ctx.sessionPersistence.open(old.id, 'read')
    try {
      const stored = await reader.read()
      assert.ok(stored.events.some(event => event.type === 'agent/inbox/spliced'))
      assert.ok(!stored.events.some(event => event.type === 'user/message'))
    } finally { await reader.close() }
    let restoredPause
    const stop = f.ctx.on('agent/created', ({ agent, source }) => {
      if (source === 'resume' && agent.id === old.id) restoredPause = f.pause('restored_manually', agent)
    })
    const resumed = await f.resume(old.id); stop(); f.agent = resumed.agent
    await parked(f, [first, steering])
    capability.release(); await parked(f, [first, steering])
    restoredPause.release(); await f.agent.whenIdle(); onceEach(f, [first, steering])
    Object.assign(f.observations, { real_jsonl_pending_preserved: true, old_capability_cannot_wake: true,
      manual_hold_before_resume_driving: true, automatic_crash_recovery: false })
  }, true) },
  { id: 'L12', name: 'pause is local to its Agent', run: () => fixture(async f => {
    const capability = f.pause(), first = message('FIRST'), other = message('OTHER'), second = await f.create()
    f.agent.followup(first); second.agent.followup(other); await second.agent.whenIdle()
    assert.deepEqual(admitted(f), [other.id]); assert.deepEqual(pendingIds(f.agent), [first.id])
    capability.release(); await f.agent.whenIdle(); onceEach(f, [first, other])
    Object.assign(f.observations, { other_agent_affected: false, each_input_once: true })
  }) },
]
