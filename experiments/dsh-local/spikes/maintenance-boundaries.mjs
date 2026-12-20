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

const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const gate = () => Promise.withResolvers()

/** Native services only; no host, persistence adapter, provider, credentials or network client. */
async function fixture(run) {
  const ctx = new Context(), handles = [], releases = [], traces = [], events = []
  const failed = gate()
  failed.promise.catch(() => {})
  let modelEntries = 0
  ctx.provide('llm', { prepareCall() { modelEntries++; throw new Error('MODEL_ENTRY_FORBIDDEN') } })
  try {
    await ctx.plugin(SessionStore).await()
    await ctx.plugin(SessionProjectionRegistry).await()
    await ctx.plugin(AgentRegistry).await()
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
    await ctx.plugin(ToolsService).await()
    await ctx.plugin(NativeToolExecutor).await()
    await ctx.plugin(AgentLoop, { agents: [] }).await()
    ctx.on('agent/status', ({ agent, status }) => traces.push({ kind: 'status', id: agent.id, status }))
    ctx.on('agent/error', ({ error }) => { traces.push({ kind: 'agent-error', message: error.message }); failed.reject(error) })
    ctx.on('session/event', (session, event) => events.push({ id: session.id, type: event.type, seq: event.seq,
      ...(event.surfaceOp === undefined ? {} : { surface_op: event.surfaceOp }) }))
    const observations = {}
    const create = async () => {
      const handle = await ctx.agents.create({ sessionId: 'maintenance-probe-' + randomUUID(),
        meta: { cwd: fileURLToPath(new URL('../test-workspace/', import.meta.url)) },
        agentOptions: { provider: 'forbidden-fixture', model: 'never-call' } })
      handles.push(handle)
      handle.agent.ctx.on('agent/pre-step', async payload => {
        traces.push({ kind: 'pre-step', id: payload.agent.id, turn: payload.turn,
          message_ids: payload.messages.map(item => item.id) })
        await observations.preStep?.(payload)
        return { kind: 'reject' }
      })
      return handle
    }
    const wait = () => {
      const pending = gate()
      releases.push(pending.resolve)
      return pending
    }
    const handle = await create()
    await run({ ctx, agent: handle.agent, handle, create, wait, events, traces, observations,
      until: promise => Promise.race([promise, failed.promise]) })
    for (const current of handles) await current.agent.whenIdle()
    assert.equal(modelEntries, 0)
    assert.ok(!traces.some(item => item.kind === 'agent-error'), JSON.stringify(traces.filter(item => item.kind === 'agent-error')))
    assert.ok(!events.some(event => ['request/header', 'assistant/message', 'step/start'].includes(event.type)))
    assert.ok(!events.some(event => event.surface_op?.op === 'replace'))
    return { observations, trace: traces, events, model_entries: modelEntries, actual_model_requests: 0,
      history_replacements: 0, synthetic_only: true }
  } finally {
    // Always release synthetic waits, even after a failed assertion; never leave a native Agent parked.
    for (const release of releases) release()
    for (const handle of handles.reverse()) await handle.dispose()
    await ctx.fiber.dispose()
  }
}

function starts(events, agent) { return events.filter(event => event.id === agent.id && event.type === 'turn/start').length }
async function stillPending(promise) {
  let done = false
  promise.then(() => { done = true }, () => { done = true })
  await nextTick()
  assert.equal(done, false)
}

/** These are observations of the fixed native runtime, not a MemoryHub scheduler implementation. */
export const maintenanceProbes = [
  { id: 'M1', name: 'idle maintenance claims synchronously despite an idle public status', run: () => fixture(async f => {
    const hold = f.wait()
    let entered = false
    const task = f.agent.runMaintenance(async signal => {
      entered = true
      assert.equal(signal.aborted, false)
      await hold.promise
      return 'maintenance-value'
    })
    assert.equal(entered, true)
    assert.equal(f.agent.status, 'idle')
    assert.throws(() => f.agent.runMaintenance(async () => {}), /active work/)
    const idle = f.agent.whenIdle()
    await stillPending(idle)
    assert.equal(starts(f.events, f.agent), 0)
    hold.resolve()
    assert.equal(await task, 'maintenance-value')
    await idle
    f.observations.public_status_during_maintenance = 'idle'
    f.observations.second_maintenance = 'synchronously_rejected'
  }) },
  { id: 'M2', name: 'followup waits behind maintenance and whenIdle follows the released turn', run: () => fixture(async f => {
    const hold = f.wait(), step = f.wait(), reached = f.wait()
    f.observations.preStep = async () => { reached.resolve(); await step.promise }
    const task = f.agent.runMaintenance(() => hold.promise)
    const input = message('SYNTHETIC_FOLLOWUP')
    f.agent.followup(input)
    assert.equal(f.agent.inbox.nextTurn[0].id, input.id)
    assert.equal(starts(f.events, f.agent), 0)
    const idle = f.agent.whenIdle()
    await stillPending(idle)
    hold.resolve()
    await task
    await f.until(reached.promise)
    assert.equal(f.agent.status, 'running')
    await stillPending(idle)
    step.resolve()
    await idle
    assert.equal(starts(f.events, f.agent), 1)
    assert.ok(f.traces.some(item => item.kind === 'pre-step' && item.message_ids.includes(input.id)))
    f.observations.followup = 'queued_then_claimed'
    delete f.observations.preStep
  }) },
  { id: 'M3', name: 'steering also waits behind maintenance', run: () => fixture(async f => {
    const hold = f.wait(), task = f.agent.runMaintenance(() => hold.promise), input = message('SYNTHETIC_STEER')
    f.agent.steer(input)
    assert.equal(f.agent.inbox.nextStep[0].id, input.id)
    assert.equal(starts(f.events, f.agent), 0)
    hold.resolve()
    await task
    await f.agent.whenIdle()
    assert.equal(starts(f.events, f.agent), 1)
    assert.ok(f.traces.some(item => item.kind === 'pre-step' && item.message_ids.includes(input.id)))
    f.observations.steering = 'queued_then_claimed'
  }) },
  { id: 'M4', name: 'injection alone remains parked without waking a turn', run: () => fixture(async f => {
    const hold = f.wait(), task = f.agent.runMaintenance(() => hold.promise), input = message('SYNTHETIC_INJECT')
    f.agent.inject(input)
    hold.resolve()
    await task
    await f.agent.whenIdle()
    assert.equal(starts(f.events, f.agent), 0)
    assert.equal(f.agent.inbox.nextStep[0].id, input.id)
    f.agent.followup(message('SYNTHETIC_WAKE'))
    await f.agent.whenIdle()
    assert.ok(f.traces.some(item => item.kind === 'pre-step' && item.message_ids.includes(input.id)))
    f.observations.injection = 'no_automatic_wake'
  }) },
  { id: 'M5', name: 'running pre-step rejects a maintenance claim', run: () => fixture(async f => {
    const hold = f.wait(), reached = f.wait()
    f.observations.preStep = async () => { reached.resolve(); await hold.promise }
    f.agent.followup(message('SYNTHETIC_RUNNING'))
    await f.until(reached.promise)
    let entered = false
    assert.equal(f.agent.status, 'running')
    assert.throws(() => f.agent.runMaintenance(async () => { entered = true }), /active work/)
    assert.equal(entered, false)
    hold.resolve()
    await f.agent.whenIdle()
    delete f.observations.preStep
    f.observations.running_claim = 'synchronously_rejected'
  }) },
  { id: 'M6', name: 'maintenance errors propagate to the caller but release queued input', run: () => fixture(async f => {
    const hold = f.wait(), expected = new Error('SYNTHETIC_MAINTENANCE_FAILURE')
    const task = f.agent.runMaintenance(async () => { await hold.promise; throw expected })
    const failure = assert.rejects(task, error => error === expected)
    f.agent.followup(message('SYNTHETIC_AFTER_FAILURE'))
    const idle = f.agent.whenIdle()
    hold.resolve()
    await failure
    await idle
    assert.equal(starts(f.events, f.agent), 1)
    assert.equal(await f.agent.runMaintenance(async () => 'recovered'), 'recovered')
    f.observations.failure = 'original_error_preserved'
    f.observations.whenIdle = 'quiescence_only'
  }) },
  { id: 'M7', name: 'cancel aborts the signal and clears input but cannot force a callback to settle', run: () => fixture(async f => {
    const hold = f.wait()
    let signal
    const task = f.agent.runMaintenance(async current => { signal = current; await hold.promise })
    f.agent.followup(message('SYNTHETIC_CANCELLED_INPUT'))
    f.agent.cancel({ kind: 'user' })
    assert.equal(signal.aborted, true)
    assert.equal(signal.reason.kind, 'user')
    assert.equal(f.agent.inbox.nextTurn.length, 0)
    assert.throws(() => f.agent.runMaintenance(async () => {}), /active work/)
    await stillPending(f.agent.whenIdle())
    hold.resolve()
    await task
    await f.agent.whenIdle()
    assert.equal(starts(f.events, f.agent), 0)
    await f.agent.runMaintenance(async next => assert.equal(next.aborted, false))
    f.observations.cancellation = 'cooperative_only'
  }) },
  { id: 'M8', name: 'keepInbox cancellation preserves the latched wake until maintenance settles', run: () => fixture(async f => {
    const hold = f.wait(), task = f.agent.runMaintenance(() => hold.promise), input = message('SYNTHETIC_KEEP_INPUT')
    f.agent.followup(input)
    f.agent.cancel({ kind: 'user' }, { keepInbox: true })
    assert.equal(f.agent.inbox.nextTurn[0].id, input.id)
    assert.equal(starts(f.events, f.agent), 0)
    hold.resolve()
    await task
    await f.agent.whenIdle()
    assert.equal(starts(f.events, f.agent), 1)
    f.observations.keepInbox = 'retained_then_claimed'
  }) },
  { id: 'M9', name: 'disposal aborts and drains maintenance before removing the Agent', run: () => fixture(async f => {
    const hold = f.wait()
    let signal
    const task = f.agent.runMaintenance(async current => { signal = current; await hold.promise })
    f.agent.followup(message('SYNTHETIC_DISPOSE_INPUT'))
    const disposal = f.handle.dispose()
    await nextTick()
    assert.equal(signal.aborted, true)
    assert.equal(signal.reason.kind, 'disposed')
    await stillPending(disposal)
    hold.resolve()
    await task
    await disposal
    assert.equal(f.ctx.agents.get(f.agent.id), undefined)
    assert.equal(starts(f.events, f.agent), 0)
    f.observations.disposal = 'abort_then_drain_then_unregister'
  }) },
  { id: 'M10', name: 'whenIdle does not reserve a later maintenance opportunity', run: () => fixture(async f => {
    await f.agent.whenIdle()
    f.agent.followup(message('SYNTHETIC_INTERVENING_WAKE'))
    assert.equal(f.agent.status, 'running')
    assert.throws(() => f.agent.runMaintenance(async () => {}), /active work/)
    await f.agent.whenIdle()
    await f.agent.runMaintenance(async () => {})
    f.observations.whenIdle = 'observation_not_reservation'
  }) },
  { id: 'M11', name: 'direct Session writes bypass the Agent maintenance phase', run: () => fixture(async f => {
    const hold = f.wait(), task = f.agent.runMaintenance(() => hold.promise)
    const before = { seq: f.agent.session.seq, nodes: [...f.agent.session.surface.nodes] }
    f.agent.session.append('user/message', createUserMessage({ source: { kind: 'synthetic-external-plugin' },
      content: [{ type: 'text', text: 'SYNTHETIC_EXTERNAL_WRITE' }] }), { surfaceOp: 'append' })
    assert.equal(f.agent.session.seq, before.seq + 1)
    assert.notDeepEqual(f.agent.session.surface.nodes, before.nodes)
    assert.equal(starts(f.events, f.agent), 0)
    hold.resolve()
    await task
    f.observations.lock_scope = 'agent_driver_only'
    f.observations.direct_session_write = 'allowed'
  }) },
  { id: 'M12', name: 'turn/end notification is not a maintenance admission token', run: () => fixture(async f => {
    const atEnd = []
    f.ctx.on('session/event', (session, event) => {
      if (session.id !== f.agent.id || event.type !== 'turn/end') return
      const observation = { status: f.agent.status, claim: 'unexpectedly_admitted' }
      try { f.agent.runMaintenance(async () => {}).catch(() => {}) }
      catch (error) { observation.claim = /active work/.test(error.message) ? 'rejected_active_work' : 'unexpected_error' }
      atEnd.push(observation)
    })
    f.agent.followup(message('SYNTHETIC_END_BOUNDARY'))
    await f.agent.whenIdle()
    assert.deepEqual(atEnd, [{ status: 'running', claim: 'rejected_active_work' }])
    await f.agent.runMaintenance(async () => {})
    f.observations.status_at_turn_end = atEnd[0].status
  }) },
  { id: 'M13', name: 'maintenance is local to one Agent rather than a process-wide lock', run: () => fixture(async f => {
    const second = await f.create(), hold = f.wait(), task = f.agent.runMaintenance(() => hold.promise)
    second.agent.followup(message('SYNTHETIC_OTHER_AGENT'))
    await second.agent.whenIdle()
    assert.equal(starts(f.events, second.agent), 1)
    assert.equal(starts(f.events, f.agent), 0)
    assert.throws(() => f.agent.runMaintenance(async () => {}), /active work/)
    hold.resolve()
    await task
    f.observations.lock_scope = 'one_agent'
  }) },
  { id: 'M14', name: 'a detached disposed Agent object is not a liveness capability', run: () => fixture(async f => {
    await f.handle.dispose()
    assert.equal(f.ctx.agents.get(f.agent.id), undefined)
    let entered = false
    await f.agent.runMaintenance(async () => { entered = true })
    assert.equal(entered, true)
    f.observations.stale_handle_maintenance = 'admitted_without_registry_membership'
  }) },
]
