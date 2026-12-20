import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import test from 'node:test'
import { patchRuntime, patchWriterProof } from '../../../native-patches/request-pause.mjs'

const pauseStatus = patchRuntime().targets.map(target => target.state)
const skip = pauseStatus.every(state => state === 'original')
  || patchWriterProof().targets.every(target => target.state === 'original')
const check = (name, run) => test(name, { skip: skip ? 'Requires the optional writer proof layer' : false }, run)

async function runtime(t, persistBeforeAgent) {
  const ctx = new Context(), handles = []
  t.after(async () => {
    for (const handle of handles.reverse()) await handle.dispose()
    await ctx.fiber.dispose()
  })
  const root = fileURLToPath(new URL(`../../../.state/writer-proof-${randomUUID()}/`, import.meta.url))
  const cwd = fileURLToPath(new URL('../../../test-workspace/', import.meta.url))
  let provider
  async function mount() {
    provider = ctx.plugin(Persistence, { root, compression: 'none' })
    await provider.await()
  }
  ctx.provide('llm', { prepareCall() { assert.fail('Writer proof does not dispatch models') } })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry]) await ctx.plugin(plugin).await()
  if (persistBeforeAgent) await mount()
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
  for (const plugin of [Tools, Executor]) await ctx.plugin(plugin).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  const sessionId = randomUUID(), agentOptions = { provider: 'forbidden', model: 'none' }
  async function own(promise) { const handle = await promise; handles.push(handle); return handle }
  return { ctx, mount, unmount: () => provider.dispose(), create: () => own(ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })),
    resume: () => own(ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })) }
}

check('only the exact live created or resumed Agent proves its writer inside active maintenance', async t => {
  const f = await runtime(t, true), old = await f.create()
  assert.equal(old.agent.confirmSessionWriter(), false)
  await old.agent.runMaintenance(async () => {
    assert.equal(await f.ctx.sessions.flush(old.agent.session), true)
    assert.equal(old.agent.confirmSessionWriter(), true)
  })
  await old.dispose()
  const resumed = await f.resume()
  await resumed.agent.runMaintenance(async signal => {
    assert.equal(resumed.agent.confirmSessionWriter(), true)
    assert.equal(old.agent.confirmSessionWriter(), false)
    resumed.agent.cancel({ kind: 'hook', reason: 'synthetic_abort' }, { keepInbox: true })
    assert.equal(signal.aborted, true)
    assert.equal(resumed.agent.confirmSessionWriter(), false)
  })
})

check('an existing writer for the same ID cannot prove a factory binding it never owned', async t => {
  const f = await runtime(t, false), { agent } = await f.create()
  await f.mount()
  const persistence = f.ctx.sessionPersistence, writer = await persistence.create(agent.session.header)
  try {
    assert.equal(persistence.confirmOwnedWriter(agent.id, writer), false)
    await writer.flush()
    const reader = await persistence.open(agent.id, 'read')
    try { assert.equal(persistence.confirmOwnedWriter(agent.id, reader), false) }
    finally { await reader.close() }
    assert.equal(persistence.confirmOwnedWriter(agent.id, writer), true)
    await agent.runMaintenance(async () => {
      assert.equal(await f.ctx.sessions.flush(agent.session), true)
      assert.equal(agent.confirmSessionWriter(), false)
    })
    const closing = writer.close()
    assert.equal(persistence.confirmOwnedWriter(agent.id, writer), false)
    await closing
    assert.equal(persistence.confirmOwnedWriter(agent.id, writer), false)
  } finally { await writer.close() }
})

check('a remounted provider does not inherit the previous writer proof', async t => {
  const f = await runtime(t, true), { agent } = await f.create()
  await agent.runMaintenance(async () => {
    assert.equal(await f.ctx.sessions.flush(agent.session), true)
    assert.equal(agent.confirmSessionWriter(), true)
    const identity = f.ctx.sessionPersistence.identity
    await f.unmount()
    assert.equal(agent.confirmSessionWriter(), false)
    await f.mount()
    assert.notEqual(f.ctx.sessionPersistence.identity, identity)
    assert.equal(f.ctx.agents.get(agent.id), agent)
    assert.equal(agent.confirmSessionWriter(), false)
  })
})
