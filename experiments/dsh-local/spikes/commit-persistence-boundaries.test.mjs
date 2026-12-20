import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const root = fileURLToPath(new URL('../.state/commit-persistence-' + randomUUID() + '/', import.meta.url))
mkdirSync(root)
const observations = []
after(() => {
  writeFileSync(join(root, 'observations.json'), JSON.stringify({ synthetic_only: true, model_calls: 0, observations }, null, 2), { flag: 'wx' })
  console.info('[commit-persistence-evidence]', JSON.stringify({ directory: root }))
})

async function fixture(t, bindWriter = true) {
  const ctx = new Context(), directory = join(root, randomUUID())
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(Persistence, { root: directory, compression: 'none' }).await()
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
  const writer = bindWriter ? await ctx.sessionPersistence.create(session.header) : null
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const first = session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'SYNTHETIC_OLD_ORIGINAL' }] }), { surfaceOp: 'append' })
  const last = session.append('assistant/message', { turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: 'SYNTHETIC_REPLY' }] }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { ctx, session, writer, first, last }
}
function replace(f) {
  const operationId = randomUUID(), nodes = [...f.session.surface.nodes]
  const event = f.session.append('user/message', createUserMessage({ source: {
    kind: 'memoryhub-commit-protocol-probe', operation_id: operationId },
    content: [{ type: 'text', text: 'SYNTHETIC_CHECKPOINT' }] }), {
    surfaceOp: { op: 'replace', startSeq: f.first.seq, endSeq: f.last.seq }, sourceEventSeqs: nodes })
  return { operationId, event }
}
async function readStored(f) {
  const reader = await f.ctx.sessionPersistence.open(f.session.id, 'read')
  try { return await reader.read() } finally { await reader.close() }
}

test('P1 a participating flush listener does not prove this Session has a writer', async t => {
  const f = await fixture(t, false)
  assert.equal(await f.ctx.sessions.flush(f.session), true)
  assert.equal(await f.ctx.sessionPersistence.stat(f.session.id), undefined)
  observations.push({ id: 'P1', status: 'PASS', flush_returned_true: true, stored_session_present: false })
})

test('P2 writer barrier and independent reader confirm the exact operation while preserving originals', async t => {
  const f = await fixture(t), { operationId, event } = replace(f)
  await assert.rejects(f.ctx.sessionPersistence.open(f.session.id, 'write'), /own/i)
  assert.equal(await f.ctx.sessions.flush(f.session), true)
  const result = await readStored(f)
  assert.deepEqual(result.events[event.seq], event)
  assert.equal(result.events.filter(item => item.data.source?.operation_id === operationId).length, 1)
  assert.ok(JSON.stringify(result.events).includes('SYNTHETIC_OLD_ORIGINAL'))
  const replay = Session.create(f.session.id, result.events, f.session.header, 0)
  const text = JSON.stringify(replay.deriveMessages())
  assert.match(text, /SYNTHETIC_CHECKPOINT/)
  assert.doesNotMatch(text, /SYNTHETIC_OLD_ORIGINAL/)
  observations.push({ id: 'P2', status: 'PASS', operation_count: 1, exact_record_match: true,
    original_in_log: true, replay_preserves_replacement: true, second_writer_rejected: true })
})

test('P3 a failed aggregate flush can coexist with an applied record; retry only the barrier, never append', async t => {
  const f = await fixture(t), { operationId, event } = replace(f)
  const stopFailure = f.ctx.on('session/flush', () => { throw new Error('SYNTHETIC_EXTRA_LISTENER_FAILURE') })
  await assert.rejects(f.ctx.sessions.flush(f.session), /SYNTHETIC_EXTRA_LISTENER_FAILURE/)
  const visible = await readStored(f)
  assert.deepEqual(visible.events[event.seq], event)
  // Visibility alone is not a durability promise; obtain a successful real barrier before confirming.
  stopFailure()
  assert.equal(await f.ctx.sessions.flush(f.session), true)
  const confirmed = await readStored(f)
  assert.equal(confirmed.events.filter(item => item.data.source?.operation_id === operationId).length, 1)
  assert.equal(confirmed.events.length, visible.events.length)
  observations.push({ id: 'P3', status: 'PASS', aggregate_flush_rejected: true, record_visible_after_error: true,
    retry_barrier_succeeded: true, appended_again: false, operation_count: 1 })
})
