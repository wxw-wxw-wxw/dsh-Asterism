import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import Query from '@deepseek-ai/dsh-session-query-sqlite'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { TurnCollector, canonicalWorkspace, closedTurns } from '../src/collector.ts'
import { CaptureJournal, sourceIdentity, storageKey } from '../src/journal.ts'
import { projectUrl, readProjectGate } from '../src/index.ts'
import * as capture from '../src/index.ts'
import * as sessionCapture from '../src/session-capture.ts'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))
const workspace = join(runtimeRoot, 'test-workspace')
mkdirSync(workspace, { recursive: true })

async function nativeContext(t, persistenceRoot) {
  const ctx = new Context()
  await ctx.plugin(SessionStore).await()
  if (persistenceRoot) await ctx.plugin(Persistence, { root: persistenceRoot, compression: 'none' }).await()
  await ctx.plugin(Query, { path: ':memory:', openAt: 'never' }).await()
  t.after(() => ctx.fiber.dispose())
  return ctx
}

async function fixture(t, { persistent = false } = {}) {
  const directory = join(runtimeRoot, '.state', `capture-test-${randomUUID()}`)
  const persistenceRoot = persistent ? join(directory, 'dsh-logs') : undefined
  const ctx = await nativeContext(t, persistenceRoot)
  const journal = new CaptureJournal(join(directory, 'capture'), 'fixture-project')
  t.after(() => journal.close())
  const gate = { id: 'fixture-project', root_path: canonicalWorkspace(workspace), capture_enabled: true, updated_at: 'revision-1' }
  const reports = []
  const collector = new TurnCollector(journal, async () => ({ ...gate }), id => ctx.sessionQuery.readSession(id),
    () => ctx.sessions.list().map(session => ({ header: session.header, seq: session.seq })), value => reports.push(value))
  ctx.on('session/created', session => collector.observe(session.header, session.seq))
  return { ctx, journal, collector, gate, directory, persistenceRoot, reports }
}

function begin(session, turn = 1, text = 'PRIVATE_HUMAN_INPUT') {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }), { surfaceOp: 'append' })
}

function finish(session, turn = 1, reason = { kind: 'completed' }) {
  session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'PRIVATE_ASSISTANT_REPLY' }],
  }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason })
}

function stored(journal) {
  return readdirSync(journal.directory, { withFileTypes: true }).filter(item => item.isDirectory())
    .flatMap(item => readdirSync(join(journal.directory, item.name)).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(join(journal.directory, item.name, name), 'utf8'))))
}

test('a bound session keeps its first new turn while automatic capture waits for the backend', { timeout: 10000 }, async t => {
  const ctx = await nativeContext(t)
  const directory = join(runtimeRoot, '.state', `capture-test-${randomUUID()}`)
  const session = ctx.sessions.create(SessionId(randomUUID()), { meta: { cwd: workspace } })
  begin(session, 1, 'Existing history')
  finish(session, 1)
  const lookup = Promise.withResolvers(), available = Promise.withResolvers()
  const path = `/session-library-bindings/${session.id}`
  const libraryId = 'e4db5f16-6ad8-4c13-9ca1-236762f5f089'
  t.after(() => available.resolve())
  ctx.provide('memoryhubLibraryBackend', () => 'http://127.0.0.1:41889')
  ctx.provide('llm', { prepareCall: () => assert.fail('The unavailable archive must not call the model') })
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname !== path) return new Response(null, { status: 503 })
    lookup.resolve()
    await available.promise
    return Response.json({ session_id: session.id, workspace_root: workspace,
      library: { id: libraryId, kind: 'project', capture_enabled: true, updated_at: 'revision-1' } })
  })
  await ctx.plugin(sessionCapture, { intervalMs: 100, stateDirectory: directory }).await()
  await lookup.promise
  begin(session, 2, 'First new turn')
  finish(session, 2)
  available.resolve()

  const inbox = join(directory, session.id, storageKey(libraryId), storageKey(session.id))
  const turns = () => existsSync(inbox) ? readdirSync(inbox).filter(name => /^turn-.*\.json$/.test(name)) : []
  for (let tries = 0; !turns().length && tries < 100; tries++) await wait(30)
  const [file] = turns()
  assert.equal(turns().length, 1)
  assert.equal(JSON.parse(readFileSync(join(inbox, file), 'utf8')).turn, 2)
})

test('a fresh native session retains turn one when its workspace binding arrives after the first 404', async t => {
  const ctx = await nativeContext(t)
  const directory = join(runtimeRoot, '.state', 'capture-test-' + randomUUID())
  const id = SessionId('session-' + randomUUID()), libraryId = randomUUID()
  const first = Promise.withResolvers()
  let bound = false
  ctx.provide('memoryhubLibraryBackend', () => 'http://127.0.0.1:41889')
  ctx.provide('llm', { prepareCall: () => assert.fail('No live analysis') })
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname !== '/session-library-bindings/' + id) return new Response(null, { status: 503 })
    if (!bound) { first.resolve(); return new Response(null, { status: 404 }) }
    return Response.json({ session_id: id, workspace_root: workspace,
      library: { id: libraryId, kind: 'project', capture_enabled: true, updated_at: 'revision-1' } })
  })
  await ctx.plugin(sessionCapture, { intervalMs: 100, stateDirectory: directory }).await()
  const session = ctx.sessions.create(id, { meta: { cwd: workspace } })
  await first.promise
  await new Promise(resolve => setImmediate(resolve))
  begin(session, 1, 'Before binding')
  finish(session, 1)
  bound = true
  ctx.emit('memoryhub/session-library-bound', id, 'revision-1')
  const inbox = join(directory, id, storageKey(libraryId), storageKey(id))
  const turns = () => existsSync(inbox) ? readdirSync(inbox).filter(name => /^turn-.*\.json$/.test(name)) : []
  for (let tries = 0; !turns().length && tries < 100; tries++) await wait(30)
  assert.equal(turns().length, 1)
  assert.equal(JSON.parse(readFileSync(join(inbox, turns()[0]), 'utf8')).turn, 1)
})

test('desktop rebind changes the capture worker without importing previous turns into the new library', async t => {
  const ctx = await nativeContext(t)
  const directory = join(runtimeRoot, '.state', 'capture-test-' + randomUUID())
  const id = SessionId('session-' + randomUUID()), original = randomUUID()
  const session = ctx.sessions.create(id, { meta: { cwd: workspace } })
  begin(session, 1, 'Existing history')
  finish(session, 1)
  let owner = original
  ctx.provide('memoryhubLibraryBackend', () => 'http://127.0.0.1:41889')
  ctx.provide('llm', { prepareCall: () => assert.fail('No live analysis') })
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname !== '/session-library-bindings/' + id) return new Response(null, { status: 503 })
    return Response.json({ session_id: id, workspace_root: workspace,
      library: { id: owner, kind: 'project', capture_enabled: true, updated_at: owner } })
  })
  await ctx.plugin(sessionCapture, { intervalMs: 100, stateDirectory: directory }).await()
  const root = library => join(directory, id, storageKey(library))
  for (let n = 0; !existsSync(root(original)) && n < 100; n++) await wait(25)
  assert.ok(existsSync(root(original)))
  owner = randomUUID()
  ctx.emit('memoryhub/session-library-bound', id, owner, owner)
  begin(session, 2, 'New library')
  finish(session, 2)
  const pending = library => stored({ directory: root(library) }).map(row => row.turn)
  for (let n = 0; (!existsSync(root(owner)) || !pending(owner).length) && n < 100; n++) await wait(25)
  assert.deepEqual(pending(owner), [2])
  assert.deepEqual(pending(original), [])
})

test('interleaved sessions stay independent and retain source metadata without body diagnostics', async t => {
  const { ctx, collector, journal, reports } = await fixture(t)
  await collector.tick()
  const first = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  const second = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(first)
  begin(second)
  finish(second)
  finish(first, 1, { kind: 'aborted', reason: { kind: 'user' } })
  await collector.tick()
  const copies = stored(journal)
  assert.equal(copies.length, 2)
  assert.deepEqual(new Set(copies.map(copy => copy.sourceHeader.id)), new Set([first.id, second.id]))
  assert.equal(copies.find(copy => copy.sourceHeader.id === first.id).endReason, 'aborted')
  for (const copy of copies) {
    assert.equal(copy.events[0].type, 'turn/start')
    assert.equal(copy.events.at(-1).type, 'turn/end')
    assert.deepEqual(copy.events, (await ctx.sessionQuery.readSession(copy.sourceHeader.id)).events)
  }
  assert.ok(!JSON.stringify(reports).includes('PRIVATE_'))
})

test('initial enable and a baseline-straddling turn do not import historical or partial turns', async t => {
  const { ctx, collector, journal } = await fixture(t)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session, 1)
  finish(session, 1)
  begin(session, 2)
  await collector.tick()
  finish(session, 2)
  await collector.tick()
  assert.equal(stored(journal).length, 0)
  begin(session, 3)
  finish(session, 3)
  await collector.tick()
  assert.deepEqual(stored(journal).map(copy => copy.turn), [3])
})

test('unfinished turns are held until the actual whole turn ends; repeated scans are idempotent', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  await collector.tick()
  assert.equal(stored(journal).length, 0)
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, -1)
  finish(session)
  await collector.tick()
  await collector.tick()
  assert.equal(stored(journal).length, 1)
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, session.seq - 1)
})

test('native injection roles and tool evidence remain distinguishable in the independent copy', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  session.append('user/message', createUserMessage({
    source: { kind: 'fixture-context' }, content: [{ type: 'text', text: 'PRIVATE_CONTEXT' }],
  }), { surfaceOp: 'append' })
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'tool-call', id: 'fixture-call', name: 'fixture_echo', arguments: '{}' }],
  }) }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'fixture-call', name: 'fixture_echo', arguments: '{}' })
  session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
    callId: 'fixture-call', content: [{ type: 'text', text: 'PRIVATE_TOOL_DETAIL' }], isError: false,
  }) }, { surfaceOp: 'append' })
  finish(session)
  await collector.tick()
  const [copy] = stored(journal)
  assert.deepEqual(copy.events.filter(event => event.type === 'user/message').map(event => event.data.source.kind), ['user', 'fixture-context'])
  assert.equal(copy.events.find(event => event.type === 'tool/call').data.callId,
    copy.events.find(event => event.type === 'tool/result').data.message.toolCallId)
})

test('project isolation rejects parent directories, unrelated sources and subagent helper sessions', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  for (const meta of [{ cwd: runtimeRoot }, { cwd: workspace, origin: 'subagent', parentSession: 'fixture-parent' }]) {
    const session = ctx.sessions.create(undefined, { meta })
    begin(session)
    finish(session)
  }
  await collector.tick()
  assert.equal(stored(journal).length, 0)
  assert.equal(Object.keys(journal.state.streams).length, 0)
})

test('personal recall and explicit proposal turns are skipped without blocking the next archive', async t => {
  const { ctx, collector, journal, reports } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  session.append('tool/call', { turn: 1, step: 1, callId: 'personal', name: 'memory_me_search', arguments: '{}' })
  session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: 'personal',
    content: [{ type: 'text', text: 'PRIVATE_PERSONAL' }], isError: false }) }, { surfaceOp: 'append' })
  finish(session)
  begin(session, 2, '记忆建议：PRIVATE_PROPOSAL')
  finish(session, 2)
  begin(session, 3, 'Next normal turn')
  finish(session, 3)
  await collector.tick()
  assert.deepEqual(stored(journal).map(turn => turn.turn), [3])
  assert.ok(reports.some(report => report.state === 'skipped-personal-recall'))
  assert.ok(reports.some(report => report.state === 'skipped-personal-suggestion'))
  assert.ok(!JSON.stringify(stored(journal)).includes('PRIVATE_PERSONAL'))
  assert.ok(!JSON.stringify(stored(journal)).includes('PRIVATE_PROPOSAL'))
})

test('recording disabled and re-enabled rebases the gap instead of retrospectively importing it', async t => {
  const { ctx, collector, journal, gate } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session, 1)
  finish(session, 1)
  await collector.tick()
  gate.capture_enabled = false
  gate.updated_at = 'revision-2'
  await collector.tick()
  begin(session, 2)
  finish(session, 2)
  gate.capture_enabled = true
  gate.updated_at = 'revision-3'
  await collector.tick()
  begin(session, 3)
  finish(session, 3)
  await collector.tick()
  assert.deepEqual(stored(journal).map(copy => copy.turn), [1, 3])
})

test('a gate change during a source read prevents persistence', async t => {
  const { ctx, collector, journal, gate, reports } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  finish(session)
  const realRead = collector.readSession
  collector.readSession = async id => {
    const snapshot = await realRead(id)
    gate.capture_enabled = false
    gate.updated_at = 'revision-2'
    return snapshot
  }
  await collector.tick()
  assert.equal(stored(journal).length, 0)
  assert.ok(reports.some(value => value.state === 'gate-changed'))
})

test('backend unavailability leaves the cursor unchanged and recovers without a duplicate copy', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  await collector.tick()
  finish(session)
  const original = collector.readProject
  collector.readProject = async () => { throw new Error('PRIVATE_BACKEND_BODY') }
  await assert.rejects(collector.tick())
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, -1)
  collector.readProject = original
  await collector.tick()
  assert.equal(stored(journal).length, 1)
})

test('crash after writing the raw copy but before publishing its cursor retries the same file', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  await collector.tick()
  finish(session)
  const original = journal.publish.bind(journal)
  journal.publish = () => { throw new Error('Simulated checkpoint write failure') }
  await collector.tick()
  assert.equal(stored(journal).length, 1)
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, -1)
  journal.publish = original
  await collector.tick()
  assert.equal(stored(journal).length, 1)
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, session.seq - 1)
})

test('corrupted pending copy fails closed rather than overwriting evidence or advancing the cursor', async t => {
  const { ctx, collector, journal } = await fixture(t)
  await collector.tick()
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  await collector.tick()
  finish(session)
  const [turn] = closedTurns(await ctx.sessionQuery.readSession(session.id), -1, 'fixture-project')
  mkdirSync(join(journal.directory, storageKey(session.id)), { recursive: true })
  writeFileSync(journal.turnPath(turn), JSON.stringify({ changed: true }))
  await collector.tick()
  assert.equal(journal.state.streams[storageKey(session.id)].throughSeq, -1)
  assert.deepEqual(JSON.parse(readFileSync(journal.turnPath(turn), 'utf8')), { changed: true })
})

test('a restart recovers a known unprocessed turn from actual DSH cold persistence', async t => {
  const first = await fixture(t, { persistent: true })
  await first.collector.tick()
  const session = first.ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  await first.ctx.sessionPersistence.create(session.header)
  begin(session)
  await first.collector.tick()
  finish(session)
  await first.ctx.sessions.flush(session)
  const publish = first.journal.publish.bind(first.journal)
  first.journal.publish = () => { throw new Error('Crash after source-copy publication') }
  await first.collector.tick()
  first.journal.publish = publish
  assert.equal(stored(first.journal).length, 1)
  assert.equal(first.journal.state.streams[storageKey(session.id)].throughSeq, -1)
  const sessionId = session.id
  first.collector.stop()
  first.journal.close()
  await first.ctx.fiber.dispose()

  const secondCtx = await nativeContext(t, first.persistenceRoot)
  assert.equal(secondCtx.sessions.list().length, 0)
  const restored = await secondCtx.sessionQuery.readSession(sessionId)
  assert.equal(restored.events.at(-1).type, 'turn/end')
  const journal = new CaptureJournal(join(first.directory, 'capture'), 'fixture-project')
  t.after(() => journal.close())
  assert.equal(sourceIdentity(restored.session), sourceIdentity(Object.values(journal.state.streams)[0].header))
  const collector = new TurnCollector(journal, async () => first.gate,
    id => secondCtx.sessionQuery.readSession(id), () => [], () => {})
  await collector.tick()
  assert.equal(stored(journal).length, 1)
  assert.equal(stored(journal)[0].sourceHeader.id, sessionId)
  await collector.tick()
  assert.equal(stored(journal).length, 1)
  assert.equal(secondCtx.sessions.list().length, 0, 'cold reading must not create a live session')
})

test('fork inherited history is not captured again under the child identity', async t => {
  const { ctx, collector, journal } = await fixture(t)
  const parent = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(parent)
  finish(parent)
  await collector.tick()
  const child = ctx.sessions.fork(parent)
  begin(child, 2)
  finish(child, 2)
  await collector.tick()
  const copies = stored(journal)
  assert.equal(copies.length, 1)
  assert.equal(copies[0].sourceHeader.id, child.id)
  assert.equal(copies[0].turn, 2)
  assert.ok(copies[0].startSeq >= child.inheritedEventCount)
})

test('owner lock and corrupt checkpoints fail closed', async t => {
  const { journal, directory } = await fixture(t)
  assert.throws(() => new CaptureJournal(join(directory, 'capture'), 'fixture-project'), /live owner/)
  journal.close()
  writeFileSync(journal.statePath, '{invalid json')
  assert.throws(() => new CaptureJournal(join(directory, 'capture'), 'fixture-project'))
  assert.equal(existsSync(journal.lockPath), false)
})

test('backend URL restrictions and gate shape validation reject unsafe or malformed responses', async t => {
  for (const origin of ['https://127.0.0.1', 'http://example.com', 'http://user:secret@localhost', 'http://localhost/path']) {
    assert.throws(() => projectUrl(origin, 'fixture'))
  }
  assert.equal(projectUrl('http://127.0.0.1:8000', '../fixture').pathname, '/projects/..%2Ffixture')
  t.mock.method(globalThis, 'fetch', async () => Response.json({ capture_enabled: true }))
  await assert.rejects(readProjectGate(projectUrl('http://127.0.0.1:8000', 'fixture')))
  assert.throws(() => capture.apply({}, { projectId: 'fixture', analyze: 'false' }), /boolean/)
})

test('native plugin wiring captures turn notifications, unloads cleanly and recovers on reload', async t => {
  const ctx = await nativeContext(t)
  const directory = join(runtimeRoot, '.state', `capture-wire-${randomUUID()}`)
  const projectId = 'wire-project'
  const projectDirectory = join(directory, storageKey(projectId))
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: projectId, root_path: workspace, capture_enabled: true, updated_at: 'revision-1',
  }))
  const logs = []
  t.mock.method(console, 'info', (...parts) => logs.push(parts.join(' ')))
  async function until(predicate) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('Capture did not reach its expected state')
  }
  const fiber = ctx.plugin(capture, { projectId, stateDirectory: directory, intervalMs: 100 })
  await fiber.await()
  await until(() => logs.some(line => line.includes('"state":"ready"')))
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  begin(session)
  finish(session)
  await until(() => logs.some(line => line.includes('"state":"captured"')))
  await fiber.dispose()
  assert.equal(existsSync(join(projectDirectory, 'owner.lock')), false)
  begin(session, 2)
  finish(session, 2)
  const reloaded = ctx.plugin(capture, { projectId, stateDirectory: directory, intervalMs: 100 })
  await reloaded.await()
  await until(() => logs.filter(line => line.includes('"state":"captured"')).length === 2)
  await reloaded.dispose()
  assert.equal(logs.filter(line => line.includes('"state":"captured"')).length, 2)
  assert.ok(!logs.join('\n').includes('PRIVATE_'))
})
