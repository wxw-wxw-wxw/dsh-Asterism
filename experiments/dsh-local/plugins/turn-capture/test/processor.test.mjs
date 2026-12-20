import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'
import { CaptureJournal } from '../src/journal.ts'
import { TurnProcessor, backendJson, jobPath, receiptFor, streamUrl } from '../src/processor.ts'
import { readProjectGate } from '../src/index.ts'
import { closedTurns } from '../src/collector.ts'
import { AnalysisInputTooLong, buildAnalysisInput } from '../../turn-analysis/src/index.ts'
import { startSessionCapture } from '../src/session-capture.ts'
import { managementHandler } from '../../desktop-library/library-management.mjs'
import { serveArchiveStatus, archivePath, serveArchiveEvent, eventPath } from '../../desktop-library/archive-control.mjs'
import { setTimeout as wait } from 'node:timers/promises'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))
const backendRoot = fileURLToPath(new URL('../../../../../backend/', import.meta.url))
const stateRoot = join(runtimeRoot, '.state', `processor-test-${randomUUID()}`)
mkdirSync(stateRoot, { recursive: true })
let origin, child, closed

before(async () => {
  const python = spawnSync(join(backendRoot, '.venv', 'Scripts', 'python.exe'), ['-c',
    'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
  assert.equal(python.status, 0, python.stderr)
  const [executable, packages] = JSON.parse(python.stdout)
  child = spawn(executable, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
    cwd: backendRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: packages,
      MEMORYHUB_DATABASE_URL: `sqlite:///${join(stateRoot, 'test.db').replaceAll('\\', '/')}` },
  })
  closed = new Promise(resolve => child.once('close', resolve))
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Temporary backend startup timed out')), 20000)
    let output = ''
    function collect(data) {
      output += data.toString()
      const match = output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)
      if (match) { origin = match[1]; clearTimeout(timer); resolve() }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    closed.then(() => { clearTimeout(timer); reject(new Error(`Temporary backend exited: ${output.slice(-1200)}`)) })
  })
})
after(async () => { if (child && child.exitCode === null) child.kill(); if (closed) await closed })

const summary = { goal: 'Debug at 70%', facts: ['Failure reproduced'], decisions: [], suggestions: [], hypotheses: [],
  outcome: 'incomplete', outcome_detail: 'Not yet verified', next_steps: ['Continue diagnosis'] }

async function fixture(t) {
  const directory = join(stateRoot, randomUUID())
  mkdirSync(directory)
  const owner = await backendJson(new URL('/projects', origin), { name: 'Fixture', root_path: directory, capture_enabled: true })
  const project = new URL(`/projects/${owner.id}`, origin)
  const journal = new CaptureJournal(join(directory, 'capture'), owner.id)
  journal.bind(owner.root_path, owner.updated_at)
  t.after(() => journal.close())
  function turn(session = 'session-a', start = 0, title = 'Debug', type = 'debug') {
    const sourceHeader = { version: 4, id: session, cwd: owner.root_path, createdAt: 1700000000000, isSeeded: false }
    if (!journal.state.streams[Object.keys(journal.state.streams).find(key => journal.state.streams[key].header.id === session)]) {
      journal.baseline(sourceHeader, -1)
    }
    const value = { version: 1, projectId: owner.id, sourceHeader, turn: start + 1, startSeq: start, endSeq: start + 2,
      endReason: 'completed', modelSelection: { provider: 'fixture-provider', model: 'fixture-model' }, events: [
        { type: 'turn/start', seq: start, time: 1700000000000 + start, data: { turn: start + 1 } },
        { type: 'user/message', seq: start + 1, time: 1700000000001 + start,
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
        { type: 'turn/end', seq: start + 2, time: 1700000000002 + start, data: { turn: start + 1, reason: { kind: 'completed' } } },
      ] }
    journal.commit(value)
    return { value, title, type }
  }
  const calls = []
  const results = new Map()
  const reports = []
  async function analyze(input, route) {
    calls.push({ input, route })
    const expected = results.get(`${input.sessionId}/${input.turn.endSeq}`)
    const action = !input.current ? 'start' : input.current.title === expected.title ? 'continue' : 'switch'
    return { result: { action, reason: 'Fixed model response fixture', title: expected.title,
      event_type: expected.type, summary: { ...summary, goal: expected.title } } }
  }
  function add(session, start, title, type = 'debug') {
    const item = turn(session, start, title, type)
    results.set(`${session}/${item.value.endSeq}`, item)
    return item.value
  }
  const make = (model = analyze) => new TurnProcessor(journal, project, () => readProjectGate(project), model, status => reports.push(status))
  return { owner, project, journal, calls, reports, add, make, analyze }
}

test('fixed model proposals write four episodes atomically and the last survives processor restart', async t => {
  const f = await fixture(t)
  f.add('session-a', 0, 'Debug1')
  f.add('session-a', 3, 'Chat2', 'chat')
  f.add('session-a', 6, 'Debug3')
  f.add('session-a', 9, 'Work4', 'work')
  f.add('session-b', 0, 'Independent discussion', 'architecture')
  const processor = f.make()
  await processor.tick()
  assert.equal(f.calls.length, 5)
  assert.equal(f.journal.pending().length, 0)
  const rows = await backendJson(new URL(`${f.project}/events`))
  assert.equal(rows.length, 5)
  const state = await backendJson(streamUrl(f.project, 'session-a'))
  assert.equal(state.current_event.title, 'Work4')
  assert.equal(state.current_event.phase, 'open')
  assert.equal(rows.find(row => row.title === 'Debug1').summary.outcome, 'incomplete')
  assert.equal(rows.find(row => row.title === 'Debug3').phase, 'sealed')
  const notices = f.reports.filter(item => item.sealedEventId)
  assert.equal(notices.length, 3)
  assert.ok(notices.every(item => item.projectId === f.owner.id && item.sessionId === 'session-a'))
  processor.stop()
  f.add('session-a', 12, 'Work4', 'work')
  await f.make().tick()
  const resumed = await backendJson(streamUrl(f.project, 'session-a'))
  assert.equal(resumed.current_event.id, state.current_event.id)
  assert.equal((await backendJson(new URL(`${f.project}/events`))).length, 5)
})

test('a write outage reuses the durable analysis rather than paying again', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  const retrieval = { keywords: ['BUILD_FAILED'], aliases: ['构建错误'] }
  const model = async (input, route) => {
    const proposal = await f.analyze(input, route)
    return { result: { ...proposal.result, retrieval } }
  }
  const realFetch = globalThis.fetch
  let fail = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (fail && options?.method === 'POST' && String(url).endsWith('/turns')) {
      fail = false
      return new Response('', { status: 503 })
    }
    return realFetch(url, options)
  })
  const processor = f.make(model)
  await processor.tick()
  assert.equal(processor.recovery.status('session-a').issue, 'write')
  assert.ok(processor.recovery.request('session-a', processor.recovery.status('session-a').retryId))
  const cached = JSON.parse(readFileSync(jobPath(f.journal, turn), 'utf8'))
  assert.equal(cached.state, 'ready')
  assert.deepEqual(cached.payload.analysis.retrieval, retrieval)
  await processor.tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.journal.pending().length, 0)
  const found = await backendJson(new URL(`${f.project}/search?q=${encodeURIComponent('构建错误')}&phase=all&channel=aliases`))
  assert.equal(found.total, 1)
  assert.equal(found.events[0].matches[0].end_seq, turn.endSeq)
  assert.equal(found.events[0].matches[0].matched_fields[0], 'aliases_exact')
})

test('a recovered accepted switch receipt still reports sealing after a lost write response', async t => {
  const f = await fixture(t)
  f.add('session-a', 0, 'Debug'); await f.make().tick()
  f.add('session-a', 3, 'Next')
  const realFetch = globalThis.fetch
  let lose = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options)
    if (lose && options?.method === 'POST' && String(url).endsWith('/turns')) {
      lose = false; throw new Error('Synthetic lost response')
    }
    return response
  })
  const processor = f.make()
  await processor.tick()
  assert.equal(processor.recovery.status('session-a').issue, 'uncertain')
  assert.equal(f.reports.filter(item => item.sealedEventId).length, 0)
  assert.ok(processor.recovery.request('session-a', processor.recovery.status('session-a').retryId))
  await processor.tick()
  assert.equal(processor.recovery.status('session-a').phase, 'archived')
  const notices = f.reports.filter(item => item.sealedEventId)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].state, 'acknowledged')
  assert.equal(notices[0].projectId, f.owner.id)
  assert.equal(f.calls.length, 2)
})

test('lost write response followed by user deletion cleans caches without resurrecting or reanalysis', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  const realFetch = globalThis.fetch
  let lose = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const result = await realFetch(url, options)
    if (lose && options?.method === 'POST' && String(url).endsWith('/turns')) {
      lose = false
      assert.equal(result.status, 200)
      throw new Error('Lost response after commit')
    }
    return result
  })
  await f.make().tick()
  const receipt = await receiptFor(f.project, turn)
  await realFetch(`${f.project}/events/${receipt.event_id}`, { method: 'DELETE' })
  await f.make().tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.journal.pending().length, 0)
  assert.equal(existsSync(jobPath(f.journal, turn)), false)
  assert.equal((await backendJson(new URL(`${f.project}/events?status=all`))).length, 0)
})

test('failed analysis pauses its session while another session can proceed', async t => {
  const f = await fixture(t)
  f.add('session-a', 0, 'First')
  f.add('session-a', 3, 'Second')
  f.add('session-b', 0, 'Other')
  let failedCalls = 0
  const model = async (input, route) => {
    if (input.sessionId === 'session-a') { failedCalls++; throw new Error('PRIVATE_PROVIDER_BODY') }
    return f.analyze(input, route)
  }
  await f.make(model).tick()
  await f.make(model).tick()
  assert.equal(failedCalls, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.journal.pending().length, 2)
  assert.ok(!JSON.stringify(f.reports).includes('PRIVATE_'))
})

test('one approval for the failed head drains its queue in order, without exposing source or errors', async t => {
  const f = await fixture(t)
  const first = f.add('session-a', 0, 'PRIVATE_TITLE')
  const second = f.add('session-a', 3, 'Next')
  f.add('session-b', 0, 'Other')
  let fail = true
  const p = f.make(async (input, route) => {
    if (input.sessionId === 'session-a' && fail) { fail = false; throw new Error('PRIVATE_PROVIDER') }
    return f.analyze(input, route)
  })
  await p.tick()
  const state = p.recovery.status('session-a')
  assert.equal(state.issue, 'analysis')
  assert.equal(state.waiting, 1)
  assert.equal(state.endSeq, first.endSeq)
  assert.equal(p.recovery.status('session-b').phase, 'archived')
  assert.doesNotMatch(JSON.stringify(state) + readFileSync(jobPath(f.journal, first), 'utf8'), /PRIVATE/)
  await p.tick()
  assert.equal(p.recovery.request('session-b', state.retryId), false)
  assert.equal(p.recovery.request('session-a', state.retryId), true)
  assert.equal(p.recovery.request('session-a', state.retryId), false)
  await p.tick()
  assert.deepEqual(f.calls.map(c => c.input.turn.endSeq), [2, 2, 5])
  assert.equal(p.recovery.status('session-a').waiting, 0)
  assert.equal(p.recovery.status('session-a').endSeq, second.endSeq)
  assert.equal(p.recovery.request('session-a', state.retryId), false)
  for (const turn of [first, second]) assert.equal((await receiptFor(f.project, turn)).status, 'accepted')
  assert.equal(f.journal.pending().length, 0)
})

test('a retry checks the receipt before dispatch even if the event has since been deleted', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  const p = f.make()
  await p.tick()
  const receipt = await receiptFor(f.project, turn)
  const fetchOriginal = globalThis.fetch
  let hide = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (hide && String(url).endsWith('/turns/2')) return new Response(null, { status: 404 })
    return fetchOriginal(url, options)
  })
  writeFileSync(f.journal.turnPath(turn), JSON.stringify(turn))
  writeFileSync(jobPath(f.journal, turn), JSON.stringify({ version: 1, state: 'running' }))
  await p.tick()
  assert.equal(p.recovery.status('session-a').issue, 'interrupted')
  assert.ok(p.recovery.request('session-a', p.recovery.status('session-a').retryId))
  hide = false
  assert.ok((await fetchOriginal(f.project + '/events/' + receipt.event_id, { method: 'DELETE' })).ok)
  await p.tick()
  assert.equal(p.recovery.status('session-a').phase, 'deleted')
  assert.equal(f.calls.length, 1)
  assert.equal(f.journal.pending().length, 0)
})

test('oversize retry preserves original source and a second overflow disables identical retries', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'First')
  const marker = '原始对话'.repeat(5000)
  turn.events[1].data.content[0].text = marker
  writeFileSync(f.journal.turnPath(turn), JSON.stringify(turn))
  const p = f.make(async (input, route, signal, compact) => {
    buildAnalysisInput(input, 48000, true, compact)
    assert.equal(input.turn.events[1].data.content[0].text, marker)
    return f.analyze(input, route)
  })
  await p.tick()
  assert.equal(p.recovery.status('session-a').issue, 'oversize')
  const resumed = f.make(async () => { throw new AnalysisInputTooLong() })
  await resumed.tick()
  assert.ok(!resumed.recovery.request('session-a', p.recovery.status('session-a').retryId))
  assert.ok(resumed.recovery.request('session-a', resumed.recovery.status('session-a').retryId))
  await resumed.tick()
  assert.equal(resumed.recovery.status('session-a').issue, 'too-large')
  assert.equal(resumed.recovery.status('session-a').retryId, undefined)
  assert.equal(f.journal.pending()[0].events[1].data.content[0].text, marker)
  f.add('session-b', 0, 'Next')
  const other = f.journal.pending().find(item => item.sourceHeader.id === 'session-b')
  other.events[1].data.content[0].text = marker
  writeFileSync(f.journal.turnPath(other), JSON.stringify(other))
  await p.tick()
  assert.ok(p.recovery.request('session-b', p.recovery.status('session-b').retryId))
  await p.tick()
  assert.equal(p.recovery.status('session-b').phase, 'archived')
  const receipt = await receiptFor(f.project, other)
  assert.equal(receipt.status, 'accepted')
  const records = await backendJson(new URL(f.project + '/events/' + receipt.event_id + '/records'))
  const message = records.find(row => row.event_type === 'user/message')
  assert.equal(message.raw_event.data.content[0].text, marker)
  assert.equal(f.calls.length, 1)
})

test('a foreign receipt or corrupt JSON marker cannot trigger a paid retry', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  const p = f.make()
  const original = globalThis.fetch
  let conflict = true
  t.mock.method(globalThis, 'fetch', (url, options) => conflict && String(url).endsWith('/turns/2')
    ? Promise.resolve(new Response(null, { status: 409 })) : original(url, options))
  await p.tick()
  assert.equal(p.recovery.status('session-a').issue, 'receipt-conflict')
  assert.equal(p.recovery.status('session-a').retryId, undefined)
  conflict = false
  writeFileSync(jobPath(f.journal, turn), 'null')
  await p.tick()
  assert.equal(p.recovery.status('session-a').issue, 'corrupt')
  assert.equal(f.calls.length, 0)
})

test('desktop retry after owner restart checks the live binding and drains two turns into SQLite', async t => {
  const id = 'session-' + randomUUID()
  const cwd = join(stateRoot, randomUUID())
  mkdirSync(cwd)
  const binding = new URL('/session-library-bindings/' + id, origin)
  const bound = await fetch(binding, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace_root: cwd, new_library_name: 'Retry fixture' }) })
  assert.equal(bound.status, 200)
  const { library } = await bound.json()
  const header = { id, version: 4, cwd, createdAt: Date.now(), isSeeded: false }
  const events = []
  function append(type, data) {
    events.push({ type, data, seq: events.length, time: header.createdAt + events.length })
  }
  const attempts = []
  let stop
  const handlers = new Map()
  const ctx = {
    memoryhubLibraryBackend: () => origin,
    sessions: { get: () => ({ header, seq: events.length }), list: () => [{ header, seq: events.length }] },
    sessionQuery: { readSession: async () => ({ session: header, inheritedEventCount: 0, events: [...events] }) },
    on: (name, listener) => handlers.set(name, listener),
    effect: register => { stop = register() },
    llm: { prepareCall: async config => ({ config, stream: async function* (options) {
      const { turn, current } = JSON.parse(options.messages[0].content[0].text)
      attempts.push(turn.turn)
      if (attempts.length === 1) throw new Error('PRIVATE_ERROR')
      if (attempts.length === 2) {
        // Rename while a completed analysis still holds the original capture revision.
        const renamed = await fetch(new URL('/libraries/' + library.id, origin), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expected_name: library.name, name: 'Renamed fixture' }),
        })
        assert.equal((await renamed.json()).updated_at, library.updated_at)
      }
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ action: current ? 'continue' : 'start',
        title: 'Debug', event_type: 'debug', reason: 'fixture', summary }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }) },
  }
  const start = () => startSessionCapture(ctx, { stateDirectory: join(cwd, 'capture'), intervalMs: 150 })
  let control = start()
  t.after(() => stop())
  function request(retryId) {
    const path = archivePath + '?session_id=' + id + '&library_id=' + library.id
    return serveArchiveStatus(ctx, new Request('http://localhost' + path, retryId ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retryId }),
    } : {}), control)
  }
  async function until(expected) {
    let status
    for (let i = 0; i < 70; i++) {
      status = await (await request()).json()
      if (expected(status)) return status
      await wait(60)
    }
    assert.fail(JSON.stringify(status))
  }
  await until(row => row.phase === 'waiting')
  append('request/header', { header: { config: { provider: 'fixture', model: 'fixture' } } })
  for (const turn of [1, 2]) {
    append('turn/start', { turn })
    append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'source ' + turn }] })
    append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  handlers.get('session/event')(null, events.at(-1))
  const paused = await until(row => row.issue === 'analysis' && row.waiting === 1)
  await stop()
  control = start()
  const restored = await until(row => row.issue === 'analysis')
  assert.equal((await request(paused.retryId)).status, 409)
  assert.deepEqual(attempts, [1])
  const replies = await Promise.all([request(restored.retryId), request(restored.retryId)])
  assert.deepEqual(replies.map(r => r.status).sort(), [202, 409])
  await until(row => row.phase === 'archived' && row.turn === 2)
  assert.deepEqual(attempts, [1, 1, 2])
  const receipts = await Promise.all([3, 6].map(n => backendJson(new URL(binding + '/archive/turns/' + n))))
  assert.deepEqual(receipts.map(row => [row.status, row.end_seq]), [['accepted', 3], ['accepted', 6]])
  assert.equal(receipts[0].event_id, receipts[1].event_id)
  function eventRequest(selector, command) {
    const path = eventPath + '?library_id=' + library.id + '&' + selector
    return serveArchiveEvent(ctx, new Request('http://localhost' + path, command ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
    } : {}), control)
  }
  const bySession = 'session_id=' + id, byEvent = 'event_id=' + receipts[0].event_id
  const progress = await (await eventRequest(bySession)).json()
  assert.equal(progress.can_close, true)
  assert.equal(progress.library_name, 'Renamed fixture')
  assert.equal(progress.last_end_seq, 6)
  assert.deepEqual(await (await eventRequest(byEvent)).json(), progress)
  const command = { expected_current_event_id: progress.event_id, expected_updated_at: progress.updated_at }
  append('turn/start', { turn: 3 })
  const pending = await eventRequest(bySession, command)
  assert.equal(pending.status, 409)
  assert.equal((await pending.json()).state, 'pending')
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'source 3' }] })
  append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  handlers.get('session/event')(null, events.at(-1))
  await until(row => row.phase === 'archived' && row.turn === 3)
  assert.equal((await eventRequest(byEvent, command)).status, 409)
  command.expected_updated_at = (await (await eventRequest(bySession)).json()).updated_at
  assert.equal((await eventRequest(byEvent, command)).status, 200)
  assert.equal((await (await eventRequest(bySession)).json()).phase, 'sealed')
  assert.equal((await eventRequest(bySession, command)).status, 409)
  assert.deepEqual(attempts, [1, 1, 2, 3])
  append('turn/start', { turn: 4 })
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'source 4' }] })
  append('turn/end', { turn: 4, reason: { kind: 'completed' } })
  handlers.get('session/event')(null, events.at(-1))
  await until(row => row.phase === 'archived' && row.turn === 4)
  const next = await (await eventRequest(bySession)).json()
  assert.equal(next.phase, 'open')
  assert.notEqual(next.event_id, progress.event_id)
  assert.equal((await eventRequest(bySession, command)).status, 409)
  assert.equal((await (await eventRequest(byEvent)).json()).phase, 'sealed')
  const closeNext = { expected_current_event_id: next.event_id, expected_updated_at: next.updated_at }
  assert.equal((await eventRequest(bySession, closeNext)).status, 200)
  assert.deepEqual(attempts, [1, 1, 2, 3, 4])
})

test('desktop history before a live event, restart-safe recheck and explicit archive handoff', async t => {
  const id = 'session-' + randomUUID(), cwd = join(stateRoot, randomUUID())
  mkdirSync(cwd)
  const binding = new URL('/session-library-bindings/' + id, origin)
  const { library } = await (await fetch(binding, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace_root: cwd, new_library_name: 'Original' }) })).json()
  const alt = await backendJson(new URL('/libraries', origin), { name: 'Replacement', kind: 'custom' })
  const header = { id, cwd, version: 4, createdAt: Date.now() - 500 }
  const events = [], calls = []
  function append(type, data) {
    events.push({ type, data, seq: events.length, time: header.createdAt + events.length })
  }
  function start(turn, text) {
    append('turn/start', { turn })
    append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
  }
  const finish = turn => append('turn/end', { turn, reason: { kind: 'completed' } })
  append('request/header', { header: { config: { provider: 'fixture', model: 'fixture' } } })
  start(1, 'old private ' + 'a'.repeat(60000)); finish(1)
  start(2, 'ignored'); append('tool/call', { name: 'memory_me_search' }); finish(2)
  start(3, 'ignored'); append('tool/call', { name: 'knowledge_search' }); finish(3)
  let stop, fail = false
  const live = () => ({ header, seq: events.length })
  const ctx = {
    memoryhubLibraryBackend: () => origin, get: () => undefined,
    sessions: { get: live, list: () => [live()] },
    sessionQuery: { readSession: async () => ({ session: header, inheritedEventCount: 0, events: [...events] }),
      listSessions: async () => [{ header }, { header: { ...header, origin: 'subagent' } }],
      readTitle: async () => ({ title: 'Test' }) },
    on() {}, effect: fn => { stop = fn() },
    llm: { prepareCall: async config => ({ config, stream: async function* (options) {
      const { turn } = JSON.parse(options.messages[0].content[0].text)
      calls.push(turn.turn)
      if (fail) throw new Error('private provider failure')
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ action: 'start', title: 'Notes',
        event_type: 'work', reason: 'fixture', summary, retrieval: { keywords: ['fixture'], aliases: ['mock'] } }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }) },
  }
  const control = startSessionCapture(ctx, { stateDirectory: join(cwd, 'state'), intervalMs: 120 })
  t.after(() => stop())
  const handle = managementHandler(ctx, control)
  async function run(action, data = {}, status = 200) {
    const response = await handle(new Request('http://localhost/manage', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ library_id: library.id, session_id: id, action, ...data }) }))
    const body = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return body
  }
  async function until(check) {
    for (let i = 0; i < 100; i++) { if (check()) return; await wait(70) }
    assert.fail(JSON.stringify({ calls, status: control(id, library.id), alt: control(id, alt.id) }))
  }
  await until(() => control.historyReady(id, 10))
  assert.equal((await run('sessions')).sessions.length, 1)
  start(4, 'new'); finish(4)
  await until(() => control(id, library.id)?.phase === 'archived')
  const preview = await run('preview')
  assert.equal(preview.stats.duplicate, 1)
  assert.equal(preview.stats.skipped, 2)
  assert.equal(preview.stats.compact, 1)
  assert.equal(preview.ready.length, 1)
  assert.ok(!JSON.stringify(preview).includes('old private'))
  const ticket = preview.ready[0]
  await run('import', { ...ticket, proof: 'bad' }, 409)
  assert.deepEqual(calls, [4])
  fail = true
  await run('import', ticket, 502)
  fail = false
  await run('import', ticket)
  await run('import', ticket, 409)
  assert.deepEqual(calls, [4, 1, 1])
  assert.equal((await run('preview')).ready.length, 0)
  const impact = await run('impact')
  assert.equal(impact.event_count, 2)
  assert.equal(impact.open_count, 1)
  const remove = { replacement_id: alt.id, preview: impact.preview, confirm_name: library.name }
  start(5, 'active')
  assert.equal((await run('preview')).stats.unfinished, true)
  assert.equal((await run('delete', remove, 409)).state, 'pending')
  events.splice(-2)
  const originalFetch = globalThis.fetch
  let lost = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const result = await originalFetch(url, options)
    if (options?.method === 'POST' && String(url).endsWith('/deletion') && result.ok) {
      await result.body.cancel()
      lost++
      throw new Error('lost deletion acknowledgement')
    }
    return result
  })
  await run('delete', remove)
  assert.equal(lost, 1)
  await until(() => control(id, alt.id)?.phase === 'waiting')
  assert.equal((await run('preview', { library_id: alt.id })).stats.deleted, 2)
  start(5, 'future'); finish(5)
  await until(() => control(id, alt.id)?.phase === 'archived')
  assert.equal((await backendJson(new URL('/libraries/' + alt.id + '/overview', origin))).event_count, 1)
  assert.deepEqual(calls, [4, 1, 1, 5])
})

test('an ambiguous in-flight analysis is not repeated on restart', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  writeFileSync(jobPath(f.journal, turn), JSON.stringify({ version: 1, state: 'running' }))
  await f.make().tick()
  assert.equal(f.calls.length, 0)
  assert.equal(f.journal.pending().length, 1)
})

test('a user metadata change during analysis blocks the stale write and never overrides it', async t => {
  const f = await fixture(t)
  f.add('session-a', 0, 'Debug')
  await f.make().tick()
  const turn = f.add('session-a', 3, 'Debug')
  let calls = 0
  const model = async (input, route) => {
    calls++
    const state = await backendJson(streamUrl(f.project, 'session-a'))
    await fetch(`${f.project}/events/${state.current_event.id}`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event_type: 'review' }) })
    return f.analyze(input, route)
  }
  await f.make(model).tick()
  await f.make(model).tick()
  assert.equal(calls, 1)
  const job = JSON.parse(readFileSync(jobPath(f.journal, turn), 'utf8'))
  assert.equal(job.state, 'blocked')
  assert.equal(job.payload, undefined, 'a rejected proposal must not retain stale derived summary text')
  assert.equal((await backendJson(streamUrl(f.project, 'session-a'))).current_event.event_type, 'review')
})

test('corrupt source blocks only its own session and never gets silently removed', async t => {
  const f = await fixture(t)
  const bad = f.add('session-a', 0, 'Corrupt')
  f.add('session-b', 0, 'Good')
  writeFileSync(f.journal.turnPath(bad), '{bad json')
  await f.make().tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].input.sessionId, 'session-b')
  assert.equal(existsSync(f.journal.turnPath(bad)), true)
})

test('capture embeds a model selection inherited from a header outside the new turn', () => {
  const events = [
    { type: 'request/header', seq: 0, data: { header: { config: { provider: 'fixture', model: 'fixture' } } } },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const [turn] = closedTurns({ session: { id: 'fixture' }, inheritedEventCount: 0, events }, 0, 'project')
  assert.deepEqual(turn.modelSelection, { provider: 'fixture', model: 'fixture' })
})

test('explicit retry refuses a live owner and can unblock one failed analysis after stopping it', async t => {
  const f = await fixture(t)
  const turn = f.add('session-a', 0, 'Debug')
  await f.make(async () => { throw new Error('Analysis failed') }).tick()
  const args = ['--experimental-strip-types', fileURLToPath(new URL('../scripts/retry-analysis.mjs', import.meta.url)),
    '--project-id', f.owner.id, '--session-id', 'session-a', '--end-seq', String(turn.endSeq),
    '--state-directory', dirname(f.journal.directory), '--backend-url', origin]
  const locked = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true })
  assert.notEqual(locked.status, 0)
  f.journal.close()
  const retried = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true })
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(existsSync(jobPath(f.journal, turn)), false)
  assert.equal(existsSync(f.journal.turnPath(turn)), true)
  const journal = new CaptureJournal(dirname(f.journal.directory), f.owner.id)
  t.after(() => journal.close())
  const processor = new TurnProcessor(journal, f.project, () => readProjectGate(f.project), f.analyze, () => {})
  await processor.tick()
  assert.equal(f.calls.length, 1)
  assert.equal(journal.pending().length, 0)
})
