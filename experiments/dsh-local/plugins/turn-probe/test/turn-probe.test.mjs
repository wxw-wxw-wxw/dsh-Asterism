import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import * as probe from '../src/index.ts'

const workspace = fileURLToPath(new URL('../../../test-workspace/', import.meta.url))
const otherWorkspace = fileURLToPath(new URL('../../../', import.meta.url))
mkdirSync(workspace, { recursive: true })

async function setup(t) {
  const ctx = new Context()
  const sessions = ctx.plugin(SessionStore)
  await sessions.await()
  const reads = []
  const diagnostics = []
  t.mock.method(console, 'info', (...parts) => diagnostics.push(parts.join(' ')))
  ctx.on('memoryhub-probe/turn-read', read => reads.push(read))
  const fiber = ctx.plugin(probe, { workspace })
  await fiber.await()
  t.after(() => ctx.fiber.dispose())
  return { ctx, fiber, reads, diagnostics }
}

function user(session, text, source = { kind: 'user' }) {
  const message = createUserMessage({ content: [{ type: 'text', text }], source })
  return session.append('user/message', message, { surfaceOp: 'append' })
}

function assistant(session, turn, step, text) {
  const message = createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'text', text }],
  })
  return session.append('assistant/message', { turn, step, message, stream: [] }, {
    surfaceOp: 'append',
  })
}

function begin(session, turn = 1) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
}

function end(session, turn = 1, reason = { kind: 'completed' }) {
  session.append('step/end', { turn, step: 1 })
  return session.append('turn/end', { turn, reason })
}

test('one two-step turn retains original messages and tool pairing; no body in diagnostics', async t => {
  const { ctx, reads, diagnostics } = await setup(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  const prompt = user(session, 'PRIVATE_FIXTURE_PROMPT')
  user(session, 'PRIVATE_INJECTED_CONTEXT', { kind: 'fixture-context' })
  assistant(session, 1, 1, 'Need a tool')
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'fixture-call', name: 'fixture_echo', arguments: '{}',
  })
  const result = session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId: 'fixture-call', content: [{ type: 'text', text: 'PRIVATE_TOOL_RESULT' }], isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  assert.equal(reads.length, 0, 'a model step ending must not close the whole turn')
  session.append('step/start', { turn: 1, step: 2 })
  const answer = assistant(session, 1, 2, 'Final answer')
  session.append('step/end', { turn: 1, step: 2 })
  const turnEnd = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.equal(reads.length, 1)
  const [read] = reads
  assert.equal(read.endSeq, turnEnd.seq)
  assert.equal(read.events[0].type, 'turn/start')
  assert.equal(read.events.at(-1).type, 'turn/end')
  assert.equal(read.events.find(event => event.seq === prompt.seq).data.id, prompt.data.id)
  assert.equal(read.events.find(event => event.seq === prompt.seq).data.content[0].text, 'PRIVATE_FIXTURE_PROMPT')
  assert.equal(read.events.find(event => event.seq === answer.seq).data.message.id, answer.data.message.id)
  assert.equal(read.events.find(event => event.type === 'tool/call').data.callId, result.data.message.toolCallId)
  assert.ok(!diagnostics.join('\n').includes('PRIVATE_'))
  const line = diagnostics.find(item => item.startsWith('[memoryhub-turn-probe] turn-read '))
  const summary = JSON.parse(line.slice('[memoryhub-turn-probe] turn-read '.length))
  assert.equal(summary.steps, 2)
  assert.equal(summary.humanMessages, 1)
  assert.equal(summary.injectedMessages, 1)
})

test('ignores another project, including the selected workspace parent', async t => {
  const { ctx, reads } = await setup(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: otherWorkspace } })
  begin(session)
  user(session, 'Other project')
  end(session)
  assert.equal(reads.length, 0)
})

test('cancelled turn keeps its actual ending reason', async t => {
  const { ctx, reads } = await setup(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  user(session, 'A cancelled task')
  end(session, 1, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(reads.length, 1)
  assert.equal(reads[0].endReason, 'aborted')
})

test('unload removes listeners; reload produces one notification without replaying old turns', async t => {
  const { ctx, fiber, reads, diagnostics } = await setup(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session, 1)
  user(session, 'Before unload')
  end(session, 1)
  await fiber.dispose()
  begin(session, 2)
  user(session, 'While disabled')
  end(session, 2)
  assert.equal(reads.length, 1)

  const reloaded = ctx.plugin(probe, { workspace })
  await reloaded.await()
  assert.equal(reads.length, 1)
  begin(session, 3)
  user(session, 'After reload')
  end(session, 3)
  assert.deepEqual(reads.map(read => read.turn), [1, 3])
  assert.equal(diagnostics.filter(line => line === '[memoryhub-turn-probe] unloaded').length, 1)
})

test('loading during an already started turn skips its incomplete tail', async t => {
  const { ctx, fiber, reads } = await setup(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  await fiber.dispose()
  begin(session, 1)
  user(session, 'The beginning was not observed')
  const reloaded = ctx.plugin(probe, { workspace })
  await reloaded.await()
  end(session, 1)
  assert.equal(reads.length, 0)
  begin(session, 2)
  user(session, 'The next full turn is observable')
  end(session, 2)
  assert.equal(reads.length, 1)
  assert.equal(reads[0].turn, 2)
})

test('interleaved sessions have independent source ranges', async t => {
  const { ctx, reads } = await setup(t)
  const first = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  const second = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(first)
  const firstPrompt = user(first, 'Session A')
  begin(second)
  const secondPrompt = user(second, 'Session B')
  end(second)
  end(first)
  assert.equal(reads.length, 2)
  assert.equal(reads[0].sessionId, second.id)
  assert.equal(reads[1].sessionId, first.id)
  assert.equal(reads[0].events.find(event => event.type === 'user/message').data.id, secondPrompt.data.id)
  assert.equal(reads[1].events.find(event => event.type === 'user/message').data.id, firstPrompt.data.id)
})
