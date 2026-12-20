import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { deriveEventMessage, SessionStore } from '@deepseek-ai/dsh-session'
import Query from '@deepseek-ai/dsh-session-query-sqlite'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

const runtimeRoot = fileURLToPath(new URL('../', import.meta.url))
const workspace = join(runtimeRoot, 'test-workspace')
mkdirSync(workspace, { recursive: true })

async function fixture(t, { missingToolResult = false } = {}) {
  const ctx = new Context()
  ctx.plugin(SessionStore)
  const reader = ctx.plugin(Query, { path: ':memory:', openAt: 'never' })
  await reader.await()
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  const directory = join(runtimeRoot, '.state', `history-spike-${randomUUID()}`)
  mkdirSync(directory, { recursive: true })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage('PROJECT_RULE: retain Python and SQLite'),
  }, { surfaceOp: 'append' })
  const original = createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'OLD_DEBUG_EVIDENCE '.repeat(500) }],
  })
  session.append('user/message', original, { surfaceOp: 'append' })
  const toolRequest = createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'tool-call', id: 'fixture-call', name: 'fixture_echo', arguments: '{}' }],
  })
  session.append('assistant/message', { turn: 1, step: 1, message: toolRequest, stream: [] }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'fixture-call', name: 'fixture_echo', arguments: '{}' })
  if (!missingToolResult) session.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({
      callId: 'fixture-call', content: [{ type: 'text', text: 'ORIGINAL_TOOL_DETAIL' }], isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('step/start', { turn: 1, step: 2 })
  session.append('assistant/message', {
    turn: 1, step: 2, stream: [], message: createAssistantMessage({
      source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Old debug resolved' }],
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  const current = createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'CURRENT_STEP_8: keep working on the new requirement' }],
  })
  session.append('user/message', current, { surfaceOp: 'append' })
  return { ctx, session, directory, original, current }
}

/** Experimental ordering only: copy and verify first, then use the native atomic replacement. */
async function archiveCompletedTurn(ctx, session, turn, archivePath) {
  const snapshot = await ctx.sessionQuery.readSession(session.id)
  const start = snapshot.events.find(event => event.type === 'turn/start' && event.data.turn === turn)
  const end = snapshot.events.find(event => event.type === 'turn/end' && event.data.turn === turn)
  if (!start || !end || end.data.reason.kind !== 'completed') throw new Error('Only a completed fixture turn may be archived')
  const raw = snapshot.events.filter(event => event.seq >= start.seq && event.seq <= end.seq)
  const calls = new Set(raw.filter(event => event.type === 'tool/call').map(event => event.data.callId))
  const results = new Set(raw.filter(event => event.type === 'tool/result').map(event => event.data.message.toolCallId))
  if (calls.size !== results.size || [...calls].some(id => !results.has(id))) throw new Error('Tool calls and results must stay paired')

  const surface = await ctx.sessionQuery.readSurface(session.id)
  const selected = surface.events.filter(event => event.seq >= start.seq && event.seq <= end.seq && event.type !== 'system/message')
  if (selected.length === 0) throw new Error('No original surface remains for this fixture turn')
  const first = selected[0].seq
  const last = selected.at(-1).seq
  if (surface.events.some(event => event.seq >= first && event.seq <= last
    && ['system/message', 'developer/message'].includes(event.type))) throw new Error('Do not replace required instruction material')

  const copy = { session: snapshot.session, turn, events: raw }
  const fd = openSync(archivePath, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(copy))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  assert.deepEqual(JSON.parse(readFileSync(archivePath, 'utf8')), copy)
  const replacement = session.append('user/message', createUserMessage({
    source: { kind: 'memoryhub-spike' },
    content: [{ type: 'text', text: 'FIXTURE_SUMMARY: old debug resolved; original evidence is archived.' }],
  }), {
    surfaceOp: { op: 'replace', startSeq: first, endSeq: last },
    sourceEventSeqs: selected.map(event => event.seq),
  })
  return { first, last, replacement }
}

function messageText(surface) {
  return surface.events.map(event => deriveEventMessage(event)).filter(Boolean)
    .flatMap(message => message.content).filter(block => block.type === 'text')
    .map(block => block.text).join('\n')
}

test('old original leaves the model surface while rules, current work and source copies remain readable', async t => {
  const { ctx, session, directory, original, current } = await fixture(t)
  const before = messageText(await ctx.sessionQuery.readSurface(session.id))
  const archivePath = join(directory, 'turn-1.json')
  await archiveCompletedTurn(ctx, session, 1, archivePath)
  const afterSurface = await ctx.sessionQuery.readSurface(session.id)
  const after = messageText(afterSurface)
  assert.ok(before.includes('OLD_DEBUG_EVIDENCE'))
  assert.ok(!after.includes('OLD_DEBUG_EVIDENCE'))
  assert.ok(after.includes('FIXTURE_SUMMARY'))
  assert.ok(after.includes('PROJECT_RULE: retain Python and SQLite'))
  assert.ok(after.includes('CURRENT_STEP_8'))
  assert.ok(after.length < before.length)
  assert.ok(afterSurface.events.some(event => event.type === 'user/message' && event.data.id === current.id))
  const raw = await ctx.sessionQuery.readSession(session.id)
  assert.ok(raw.events.some(event => event.type === 'user/message' && event.data.id === original.id))
  const copy = JSON.parse(readFileSync(archivePath, 'utf8'))
  assert.ok(copy.events.some(event => event.type === 'user/message' && event.data.id === original.id))
  assert.ok(copy.events.some(event => event.type === 'tool/result' && event.data.message.content[0].text === 'ORIGINAL_TOOL_DETAIL'))
})

test('a source-copy write failure keeps original model input unchanged', async t => {
  const { ctx, session, directory } = await fixture(t)
  const before = await ctx.sessionQuery.readSurface(session.id)
  const seq = session.seq
  await assert.rejects(archiveCompletedTurn(ctx, session, 1, join(directory, 'missing-parent', 'copy.json')), /ENOENT/)
  assert.equal(session.seq, seq)
  assert.deepEqual(await ctx.sessionQuery.readSurface(session.id), before)
})

test('a split tool relationship is rejected before writing or replacing', async t => {
  const { ctx, session, directory } = await fixture(t, { missingToolResult: true })
  const before = await ctx.sessionQuery.readSurface(session.id)
  await assert.rejects(archiveCompletedTurn(ctx, session, 1, join(directory, 'copy.json')), /stay paired/)
  assert.deepEqual(await ctx.sessionQuery.readSurface(session.id), before)
})

test('the unfinished current turn cannot be archived by this experiment', async t => {
  const { ctx, session, directory } = await fixture(t)
  const before = await ctx.sessionQuery.readSurface(session.id)
  await assert.rejects(archiveCompletedTurn(ctx, session, 2, join(directory, 'copy.json')), /completed fixture turn/)
  assert.deepEqual(await ctx.sessionQuery.readSurface(session.id), before)
})

test('native replacement rejects stale source endpoints without appending a partial change', async t => {
  const { ctx, session, directory } = await fixture(t)
  const { first, last } = await archiveCompletedTurn(ctx, session, 1, join(directory, 'copy.json'))
  const seq = session.seq
  const before = await ctx.sessionQuery.readSurface(session.id)
  assert.throws(() => session.append('user/message', createUserMessage({
    source: { kind: 'memoryhub-spike' }, content: [{ type: 'text', text: 'Stale replacement' }],
  }), { surfaceOp: { op: 'replace', startSeq: first, endSeq: last } }), /not found in surface/)
  assert.equal(session.seq, seq)
  assert.deepEqual(await ctx.sessionQuery.readSurface(session.id), before)
})
