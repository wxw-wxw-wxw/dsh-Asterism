import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionStore } from '@deepseek-ai/dsh-session'
import Query from '@deepseek-ai/dsh-session-query-sqlite'

// Native behavior probes only: these helpers deliberately have no production exit policy.
async function fixture(t, { laterSystem = false } = {}) {
  const ctx = new Context()
  ctx.plugin(SessionStore)
  await ctx.plugin(Query, { path: ':memory:', openAt: 'never' }).await()
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create(undefined, { meta: { cwd: fileURLToPath(new URL('../test-workspace/', import.meta.url)) } })
  const turns = []
  for (let turn = 1; turn <= 3; turn++) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) session.append('system/message', { turn, step: 1,
      message: createSystemMessage('SYSTEM_HEAD_KEEP') }, { surfaceOp: 'append' })
    const first = session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: ['OLD_EVENT', 'RECENT_SEALED_EVENT', 'CURRENT_WORK'][turn - 1] }] }), { surfaceOp: 'append' })
    if (turn === 1 && laterSystem) session.append('system/message', { turn, step: 1,
      message: createSystemMessage('LATER_PROJECT_INSTRUCTION') }, { surfaceOp: 'append' })
    const last = session.append('assistant/message', { turn, step: 1, stream: [],
      message: createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' },
        content: [{ type: 'text', text: `Reply ${turn}` }] }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    turns.push({ first, last })
  }
  return { ctx, session, turns }
}

function text(session) {
  return session.deriveMessages().flatMap(message => message.content)
    .filter(block => block.type === 'text').map(block => block.text).join('\n')
}

function span(session, start, end) {
  const nodes = session.surface.nodes
  return nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1)
}

function replace(session, nodes, label) {
  return session.append('user/message', createUserMessage({ source: { kind: 'memoryhub-spike' },
    content: [{ type: 'text', text: label }] }), {
    surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes,
  })
}

test('N1 native replacement permits shadowing a later system instruction: governance must guard it', async t => {
  const { session, turns } = await fixture(t, { laterSystem: true })
  assert.match(text(session), /LATER_PROJECT_INSTRUCTION/)
  replace(session, span(session, turns[0].first.seq, turns[0].last.seq), 'CHECKPOINT_1')
  assert.doesNotMatch(text(session), /OLD_EVENT|LATER_PROJECT_INSTRUCTION/)
  assert.match(text(session), /SYSTEM_HEAD_KEEP/)
  assert.match(text(session), /RECENT_SEALED_EVENT/)
  assert.match(text(session), /CURRENT_WORK/)
})

test('N2 repeated replacement uses surface order, including numerically reversed endpoint seqs', async t => {
  const { session, turns } = await fixture(t)
  const first = replace(session, span(session, turns[0].first.seq, turns[0].last.seq), 'CHECKPOINT_1')
  const nodes = span(session, first.seq, turns[1].last.seq)
  assert.ok(nodes[0] > nodes.at(-1))
  const beforeSeq = session.seq
  const beforeText = text(session)
  assert.throws(() => session.append('user/message', createUserMessage({ source: { kind: 'memoryhub-spike' },
    content: [{ type: 'text', text: 'INCOMPLETE_CITATION' }] }), {
    surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: [nodes[0]],
  }), /include every shadowed surface node/)
  assert.equal(session.seq, beforeSeq)
  assert.equal(text(session), beforeText)
  replace(session, nodes, 'CHECKPOINT_2')
  assert.doesNotMatch(text(session), /CHECKPOINT_1|OLD_EVENT|RECENT_SEALED_EVENT/)
  assert.match(text(session), /CHECKPOINT_2/)
  assert.match(text(session), /CURRENT_WORK/)
})

test('N3 complete-log replay preserves the replacement rather than undoing it', async t => {
  const { ctx, session, turns } = await fixture(t)
  replace(session, span(session, turns[0].first.seq, turns[0].last.seq), 'CHECKPOINT_1')
  const snapshot = await ctx.sessionQuery.readSession(session.id)
  const replayed = Session.create(session.id, snapshot.events, snapshot.session, snapshot.inheritedEventCount)
  assert.equal(text(replayed), text(session))
  assert.doesNotMatch(text(replayed), /OLD_EVENT/)
  assert.match(text(replayed), /SYSTEM_HEAD_KEEP/)
  assert.match(text(replayed), /RECENT_SEALED_EVENT/)
  assert.match(text(replayed), /CURRENT_WORK/)
  assert.ok(snapshot.events.some(event => event.type === 'user/message'
    && event.data.content.some(block => block.type === 'text' && block.text === 'OLD_EVENT')))
})

test('N4 flush without a persistence listener does not certify durability', async t => {
  const { ctx, session } = await fixture(t)
  assert.equal(await ctx.sessions.flush(session), false)
})

test('N5 a flush failure after replacement does not roll the live surface back', async t => {
  const { ctx, session, turns } = await fixture(t)
  const beforeSeq = session.seq
  replace(session, span(session, turns[0].first.seq, turns[0].last.seq), 'CHECKPOINT_1')
  ctx.on('session/flush', () => { throw new Error('FIXTURE_PERSISTENCE_FAILED') })
  await assert.rejects(ctx.sessions.flush(session), /FIXTURE_PERSISTENCE_FAILED/)
  assert.equal(session.seq, beforeSeq + 1)
  assert.match(text(session), /CHECKPOINT_1/)
  assert.doesNotMatch(text(session), /OLD_EVENT/)
  assert.match(text(session), /CURRENT_WORK/)
})
