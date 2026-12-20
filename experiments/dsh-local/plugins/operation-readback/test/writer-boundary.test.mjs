import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import test from 'node:test'

test('a materialized JSONL log and flush boolean cannot distinguish an attached writer from a closed writer', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore).await()
  const root = fileURLToPath(new URL(`../../../.state/readback-writer-boundary-${randomUUID()}/`, import.meta.url))
  await ctx.plugin(Persistence, { root, compression: 'none' }).await()
  const session = ctx.sessions.create('synthetic-writer-boundary', { meta: { cwd: root } })
  const writer = await ctx.sessionPersistence.create(session.header)
  await writer.flush()
  async function observe() {
    const signaled = await ctx.sessions.flush(session)
    const snapshot = await ctx.sessionPersistence.stat(session.id)
    const read = await ctx.sessionPersistence.open(session.id, 'read')
    try { return { signaled, snapshot, events: (await read.read()).events } }
    finally { await read.close() }
  }
  const attached = await observe()
  assert.equal(attached.signaled, true)
  assert.equal(attached.snapshot.location.kind, 'jsonl')
  await writer.close()
  const closed = await observe()
  assert.deepEqual(closed, attached)
})
