import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { KNOWLEDGE_SEARCH_LIMIT_NOTE, MAX_OUTPUT_BYTES, MemoryClient, SessionMemoryClient } from '../src/client.ts'
import { emptyReplyCue } from '../src/knowledge-empty-reply.mjs'
import { serveKnowledge } from '../../service-bridge/src/knowledge.ts'
import { knowledgePromptPrefix, knowledgeReferenceLabel, promptLibraryPrefix } from '../../prompt-library-id.mjs'
import * as plugin from '../src/index.ts'
import * as dependencyPrototype from '../../../evals/knowledge-dependent-search.mjs'
import { purpose as finalizationPurpose } from '../../../evals/knowledge-final-reply-retry.mjs'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))
const backendRoot = fileURLToPath(new URL('../../../../../backend/', import.meta.url))
const stateRoot = join(runtimeRoot, '.state', `memory-tools-test-${randomUUID()}`)
mkdirSync(stateRoot, { recursive: true })
let origin, child, closed
before(async () => {
  const python = spawnSync(join(backendRoot, '.venv/Scripts/python.exe'), ['-c',
    'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
  assert.equal(python.status, 0, python.stderr)
  const [executable, packages] = JSON.parse(python.stdout)
  child = spawn(executable, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
    cwd: backendRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: packages, MEMORYHUB_DATABASE_URL: `sqlite:///${join(stateRoot, 'test.db').replaceAll('\\', '/')}` },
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
    child.once('error', reject)
    closed.then(() => { clearTimeout(timer); reject(new Error('Temporary backend exited')) })
  })
})
after(async () => { if (child && child.exitCode === null) child.kill(); if (closed) await closed })

async function api(path, method = 'GET', body) {
  const response = await fetch(origin + path, { method, ...(body === undefined ? {} : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) })
  assert.ok(response.ok, `${method} ${path}: ${await response.clone().text()}`)
  return response.status === 204 ? null : response.json()
}

const summary = { goal: 'Diagnose cache conflict', facts: ['Failure reproduced'], decisions: [],
  suggestions: ['Inspect key composition'], hypotheses: ['Missing tenant id'], outcome: 'incomplete',
  outcome_detail: 'Not yet verified', next_steps: ['Inspect original tool result'] }

async function fixture(t, body = 'Original question', eventSummary = summary, { sealed = true, prefixHidden = 0 } = {}) {
  const directory = join(stateRoot, randomUUID())
  mkdirSync(directory)
  const owner = await api('/projects', 'POST', { name: 'Fixture', root_path: directory, capture_enabled: true })
  const base = `/projects/${owner.id}`
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    ...Array.from({ length: prefixHidden }, () => ({ type: 'user/message', data: {
      source: { kind: 'context-files' }, content: [{ type: 'text', text: 'PRIVATE_SKIPPED' }] } })),
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: body }] } },
    { type: 'user/message', data: { source: { kind: 'context-files' }, content: [{ type: 'text', text: 'PRIVATE_NATIVE' }] } },
    { type: 'assistant/message', data: { message: { content: [
      { type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: 'Visible suggestion' }] }, stream: 'PRIVATE_PROVIDER' } },
    { type: 'tool/call', data: { callId: 'call-1', name: 'inspect_cache', arguments: '{"key":"cache:v1:user"}' } },
    { type: 'tool/result', data: { message: { toolCallId: 'call-1', isError: true, content: [
      { type: 'text', text: 'CACHE_TENANT_MISSING: key lacks tenant_id' }, { type: 'image', data: 'PRIVATE_IMAGE' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ ...event, seq, time: 1700000000000 + seq }))
  const receipt = await api(base + '/streams/session-a/turns', 'POST', {
    project_revision: owner.updated_at, expected_previous_end_seq: -1, expected_current_event_id: null,
    expected_event_updated_at: null, source_header: { id: 'session-a', version: 4, cwd: owner.root_path }, events,
    analysis: { action: 'start', reason: 'fixture', title: 'Cache debug', event_type: 'debug', summary: eventSummary,
      retrieval: { keywords: ['CACHE_TENANT_MISSING'], aliases: ['缓存串租户'] } },
  })
  if (sealed) await api(base + '/streams/session-a/close', 'POST', { expected_current_event_id: receipt.event_id })
  let cwd = directory
  const agent = { session: { header: { id: randomUUID(), cwd: directory } } }
  const client = new MemoryClient(owner.id, origin, () => cwd)
  t.after(() => client.stop())
  const signal = new AbortController().signal
  return { owner, base, directory, agent, client, signal, eventId: receipt.event_id,
    endSeq: events.at(-1).seq, changeCwd: value => { cwd = value } }
}

test('native first answer sees Chat recall only after one current-model intent call per message', async t => {
  const f = await fixture(t, 'Original search token: CACHE_TENANT_MISSING')
  const chat = (await api('/libraries')).find(item => item.kind === 'chat')
  const seed = randomUUID(), seedRequest = randomUUID()
  const seedPath = '/session-library-bindings/' + seed
  await api(seedPath, 'PUT', { workspace_root: f.directory, library_id: f.owner.id })
  await api(seedPath + '/intents/' + seedRequest, 'PUT', { intent: 'chat' })
  const chatReceipt = await api(seedPath + '/archive/turns', 'POST', { project_revision: f.owner.updated_at,
    expected_archive_library_id: chat.id, expected_previous_end_seq: -1, expected_current_event_id: null,
    expected_event_updated_at: null, source_header: { id: seed, cwd: f.directory, version: 4 },
    events: [{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: { source: { kind: 'user', rpcId: seedRequest },
      content: [{ type: 'text', text: 'Chat evidence: CACHE_TENANT_MISSING' }] } }, { type: 'turn/end', data: { turn: 1 } }]
      .map((entry, seq) => ({ ...entry, seq, time: 1700000000000 + seq })),
    analysis: { action: 'start', title: 'Chat clue', reason: 'fixture', event_type: 'chat', summary } })
  await api(seedPath + '/archive/close', 'POST', { expected_current_event_id: chatReceipt.event_id })

  const ctx = new Context(), observed = [], errors = [], hits = []
  let expected = 'CHAT', run = 0
  ctx.provide('llm', { prepareCall(config, _signal, configure) {
    if (configure) {
      const { provider, model, ...controls } = config
      config = { provider, model, ...configure(controls, { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }) }
    }
    return { config, adapterDefaults: {}, async *stream(request) {
      if (request.purpose === 'memoryhub-prompt-intent') {
        assert.equal(config.model, 'fixture')
        assert.equal(config.maxTokens, 64)
        assert.equal(config.reasoningEffort, 'off')
        assert.equal(request.messages.length, 1)
        observed.push('intent')
        yield { type: 'text-delta', index: 0, text: expected }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const callId = 'intent-test-' + run
      const previous = request.messages.find(item => item.role === 'tool' && item.toolCallId === callId)
      if (!previous) {
        observed.push('first-answer')
        assert.ok(request.tools.some(tool => tool.name === 'memory_search'))
        const block = { type: 'tool-call', id: callId, name: 'memory_search', arguments: '{"query":"CACHE_TENANT_MISSING"}' }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      observed.push('after-search')
      const page = JSON.parse(previous.content[0].text)
      hits.push(page.data?.events.map(hit => hit.event_id))
      yield { type: 'text-delta', index: 0, text: 'Offline answer' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  for (const item of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(item).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true }).await()
  const id = randomUUID(), path = '/session-library-bindings/' + id
  await api(path, 'PUT', { workspace_root: f.directory, library_id: f.owner.id })
  const handle = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: f.directory },
    agentOptions: { provider: 'offline', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  const cases = [['CHAT', undefined, [f.eventId, chatReceipt.event_id]], ['explanation with CHAT', undefined, [f.eventId]],
    ['CHAT', f.owner.id, [f.eventId]]]
  for (const [label, explicit, visible] of cases) {
    expected = label
    run++
    const uuid = randomUUID(), rpcId = explicit ? promptLibraryPrefix + uuid.slice(promptLibraryPrefix.length) : uuid
    if (explicit) await api(path + '/prompts/' + rpcId, 'PUT', { library_id: explicit })
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: `question ${run}` }] }))
    await handle.agent.whenIdle()
    assert.deepEqual(errors, [])
    assert.deepEqual(hits.at(-1), visible)
    assert.equal((await api(path + '/intents/' + rpcId)).intent, label === 'CHAT' ? 'chat' : 'uncertain')
  }
  assert.deepEqual(observed, Array.from({ length: 3 }, () => ['intent', 'first-answer', 'after-search']).flat())
})

test('explicit Me proposal queues once in a real DSH turn and cannot read or confirm the draft', async t => {
  const f = await fixture(t)
  const ctx = new Context(), observed = [], results = [], errors = []
  const id = SessionId(randomUUID())
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const tools = request.tools.map(tool => tool.name)
      observed.push(tools)
      const last = [...request.messages].reverse().find(message => message.role === 'user')
      const draftTurn = last.content[0]?.text.startsWith('记忆建议：')
      const completion = request.messages.findLast(message => message.role === 'tool' && message.toolCallId === 'me-proposal-2')
      if (draftTurn && !completion) {
        for (const index of [0, 1]) {
          const block = { type: 'tool-call', id: `me-proposal-${index + 1}`, name: 'memory_me_suggest',
            arguments: '{"type":"preference","title":"Fixture proposal","content":"Prefer brief answers"}' }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        yield { type: 'text-delta', index: 0, text: 'Review in Me.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true }).await()
  await api(`/session-library-bindings/${id}`, 'PUT', { workspace_root: f.directory, library_id: f.owner.id })
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  ctx.on('session/event', (_, event) => {
    if (event.type === 'tool/result') results.push(JSON.parse(event.data.message.content[0].text).status)
  })
  async function send(text) {
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: [{ type: 'text', text }] }))
    await handle.agent.whenIdle()
  }
  await send('Normal question')
  await send('记忆建议：我喜欢简洁回复。')
  assert.deepEqual(errors, [])
  assert.deepEqual(observed.map(tools => tools.includes('memory_me_suggest')), [false, true, true])
  assert.deepEqual(results.sort(), ['already_submitted', 'pending'])
  assert.deepEqual((await api('/me/items')).items, [])
  const [suggestion] = (await api('/me/suggestions')).items
  const source = handle.agent.session.snapshotEvents().find(event => event.seq === suggestion.event_seq)
  assert.equal(suggestion.session_id, id)
  assert.equal(source.data.content[0].text, '记忆建议：我喜欢简洁回复。')
  await api(`/me/suggestions/${suggestion.id}/dismiss`, 'POST', {})
})

test('alias search -> summary -> omitted source detail follows production HTTP and native execution', async t => {
  const f = await fixture(t)
  const ctx = new Context()
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(Tools).await()
  await ctx.plugin(SessionStore).await()
  const session = ctx.sessions.create(undefined, { meta: { cwd: f.directory } })
  const beforeSeq = session.seq
  const agent = { session, ctx }
  const mounted = ctx.plugin({ inject: ['tools'], apply(scoped) {
    plugin.apply({ tools: scoped.tools, workingDirectory: { get: () => f.directory }, effect: scoped.effect.bind(scoped) },
      { projectId: f.owner.id, backendUrl: origin })
  } })
  await mounted.await()
  t.after(() => ctx.fiber.dispose())
  const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: f.signal })
  t.after(() => set.dispose())
  const schemas = ctx.tools.schemas(agent, set)
  assert.deepEqual(schemas.map(schema => schema.name).sort(), ['memory_read', 'memory_search'])
  const searchSchema = schemas.find(schema => schema.name === 'memory_search')
  assert.equal(searchSchema.parameters.properties.mode, undefined)
  assert.doesNotMatch(searchSchema.description, /mode=reranked/)
  const executor = new NativeToolExecutor(ctx)
  async function invoke(name, args, toolSet = set) {
    const batch = await executor.execute({ calls: [{ type: 'tool-call', callId: randomUUID(), name, arguments: JSON.stringify(args) }],
      agent, toolSet, signal: f.signal })
    assert.deepEqual(batch.additionalContexts, [], 'No deferred memory instruction injection')
    return batch.results[0].result
  }
  const found = await invoke('memory_search', { query: '缓存串租户', channel: 'aliases' })
  assert.equal(found.isError, false, JSON.stringify(found))
  const page = JSON.parse(found.content[0].text)
  assert.equal(page.data.events[0].event_id, f.eventId)
  const read = JSON.parse((await invoke('memory_read', { event_id: f.eventId })).content[0].text)
  assert.deepEqual(JSON.parse(read.data.text), summary)
  const hit = page.data.events[0].matches[0]
  let request = { event_id: f.eventId, mode: 'source', session_id: hit.session_id, end_seq: hit.end_seq }
  let evidence = ''
  while (request) {
    const response = JSON.parse((await invoke('memory_read', request)).content[0].text)
    assert.ok(['ok', 'empty'].includes(response.status), JSON.stringify(response))
    evidence += response.data.text ?? ''
    request = response.data.next
  }
  assert.match(evidence, /CACHE_TENANT_MISSING: key lacks tenant_id/)
  assert.ok(!evidence.includes('PRIVATE_'))
  const located = JSON.parse((await invoke('memory_read', { event_id: f.eventId, query: '缓存串租户' })).content[0].text)
  assert.equal(located.status, 'ok')
  assert.equal(located.data.text, 'Original question')
  assert.equal(located.data.source_start, 'turn_start')
  assert.equal(located.data.read_scope.kind, 'turn_source')
  assert.equal(located.data.next.session_id, hit.session_id)
  assert.equal(located.data.next.end_seq, hit.end_seq)
  assert.equal(located.data.next.query, undefined)
  assert.equal(session.seq, beforeSeq, 'Outside-turn inspection has not rewritten Session history')
  const outsideSession = ctx.sessions.create(undefined, { meta: { cwd: stateRoot } })
  const outside = { session: outsideSession, ctx }
  const excluded = await ctx.tools.resolve({ agent: outside, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: f.signal })
  assert.deepEqual(ctx.tools.schemas(outside, excluded), [])
  assert.equal(ctx.tools.executable('memory_search', outside, excluded), undefined)
  excluded.dispose()
  await mounted.dispose()
  assert.equal(ctx.tools.get('memory_search'), undefined)
  assert.equal(ctx.tools.get('memory_read'), undefined)
})

test('native tool schemas guide reranked recall into scoped original evidence', async t => {
  const f = await fixture(t)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(Tools).await()
  await ctx.plugin(SessionStore).await()
  const agent = { session: ctx.sessions.create(undefined, { meta: { cwd: f.directory } }), ctx }
  await ctx.plugin({ inject: ['tools'], apply(scoped) {
    plugin.apply({ tools: scoped.tools, workingDirectory: { get: () => f.directory }, effect: scoped.effect.bind(scoped) },
      { projectId: f.owner.id, backendUrl: origin, rerankedSearch: true })
  } }).await()
  const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: f.signal })
  try {
    const schemas = ctx.tools.schemas(agent, set)
    const search = schemas.find(schema => schema.name === 'memory_search')
    const read = schemas.find(schema => schema.name === 'memory_read')
    assert.deepEqual(search.parameters.properties.mode.enum, ['literal', 'reranked'])
    assert.match(search.description, /natural-language question.*start with one mode=reranked/)
    assert.match(search.description, /sends the query and candidate summaries to the configured provider/)
    assert.match(search.description, /use memory_read with its event_id and a short query/)
    assert.match(search.description, /session_id and end_seq.*use those references in memory_read/)
    assert.match(search.description, /Exclude candidates whose evidence conflicts/)
    assert.match(read.description, /both session_id\/end_seq from a search hit/)
    assert.match(read.description, /Cite data\.session_id and data\.event_seq/)
    assert.match(read.parameters.properties.query.description, /Short literal clue within event_id/)
    assert.match(read.description, /data\.next only when a requested fact is still missing, including on empty pages/)
  } finally { set.dispose() }
})

test('native session tools take scope from the binding on every search and read', async t => {
  const f = await fixture(t, 'First library source'), g = await fixture(t, 'Second library source')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(Tools).await()
  await ctx.plugin(SessionStore).await()
  const agents = [f, g, f].map(item => ({ session: ctx.sessions.create(SessionId(randomUUID()), { meta: { cwd: item.directory } }), ctx }))
  for (const [i, item] of [f, g].entries()) {
    await api('/session-library-bindings/' + agents[i].session.id, 'PUT',
      { library_id: item.owner.id, workspace_root: item.directory })
  }
  ctx.provide('workingDirectory', { get: session => session.header.cwd })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  await ctx.plugin(plugin, { sessionLibraries: true }).await()
  const executor = new NativeToolExecutor(ctx)
  for (const [i, agent] of agents.entries()) {
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: f.signal })
    try {
      const schemas = ctx.tools.schemas(agent, toolSet)
      assert.deepEqual(schemas.map(schema => schema.name).sort(), i === 2 ? [] : ['memory_read', 'memory_search'])
      if (i === 2) break
      const own = [f, g][i], other = [g, f][i]
      const call = async (name, args) => {
        const batch = await executor.execute({ calls: [{ type: 'tool-call', callId: randomUUID(), name, arguments: JSON.stringify(args) }],
          agent, toolSet, signal: f.signal })
        assert.deepEqual(batch.additionalContexts, [])
        const output = batch.results[0].result
        assert.equal(output.isError, false, JSON.stringify(output))
        return JSON.parse(output.content[0].text)
      }
      const page = await call('memory_search', { query: 'CACHE_TENANT_MISSING' })
      assert.deepEqual(page.data?.events.map(hit => hit.event_id), [own.eventId])
      const clue = i ? 'Second library source' : 'First library source'
      const source = await call('memory_read', { event_id: own.eventId, query: clue })
      assert.equal(source.data?.format, 'visible_sources')
      assert.equal(source.data.version_validity, 'unchecked')
      assert.equal(source.data.read_scope.kind, 'event_source')
      assert.deepEqual(source.data.records.map(row => [row.session_id, row.event_seq]), [['session-a', 1], ['session-a', 3], ['session-a', 4]])
      assert.equal(source.data.records[0].text, clue)
      assert.ok(source.data.records.every(row => !row.text.includes('PRIVATE_')))
      const continued = await call('memory_read', source.data.next)
      assert.equal(continued.data?.format, 'visible_source')
      assert.equal(continued.data.event_seq, 5)
      assert.equal(continued.data.is_error, true)
      const exact = await call('memory_read', { event_id: own.eventId, session_id: 'session-a', end_seq: own.endSeq })
      assert.equal(exact.data?.format, 'visible_source')
      assert.equal(exact.data.read_scope.kind, 'turn_source')
      assert.equal(exact.data.next.session_id, 'session-a')
      const missed = await call('memory_read', { event_id: own.eventId, query: 'absent-clue-67' })
      assert.equal(missed.data?.format, 'visible_sources')
      assert.equal(missed.data.clue_matched, false)
      assert.equal(missed.data.event_id, own.eventId)
      assert.equal((await call('memory_read', { event_id: other.eventId })).status, 'not_found')
    } finally { toolSet.dispose() }
  }
  const agent = agents[0]
  const access = `/me/sessions/${agent.session.id}`
  const item = await api('/me/items', 'POST', { type: 'preference', title: 'Isolated color', content: 'Prefer indigo.' })
  await api(access, 'PUT', { enabled: true })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: f.signal })
  try {
    assert.ok(ctx.tools.schemas(agent, toolSet).some(schema => schema.name === 'memory_me_search'))
    async function personal() {
      const batch = await executor.execute({ calls: [{ type: 'tool-call', callId: randomUUID(), name: 'memory_me_search',
        arguments: '{"query":"color"}' }], agent, toolSet, signal: f.signal })
      return JSON.parse(batch.results[0].result.content[0].text)
    }
    assert.deepEqual((await personal()).data.items, [{ id: item.id, type: 'preference', title: 'Isolated color', content: 'Prefer indigo.' }])
    const activity = async () => (await api('/me/items')).items.find(entry => entry.id === item.id)?.activity
    for (const deadline = Date.now() + 3000; !await activity() && Date.now() < deadline;) await wait(50)
    const recorded = await activity()
    assert.equal(recorded?.active_days_30d, 1)
    await api(access, 'PUT', { enabled: false })
    assert.equal((await personal()).status, 'scope_denied')
    assert.deepEqual(await activity(), recorded)
  } finally { toolSet.dispose() }
})

test('Document numbers expire per request, preserve literals and survive search exhaustion', async t => {
  const f = await fixture(t)
  const sid = randomUUID()
  await api('/session-library-bindings/' + sid, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const select = async () => {
    const rid = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    await api('/knowledge/sessions/' + sid + '/prompts/' + rid, 'PUT')
    return { rid }
  }
  let request = await select()
  const filename = 'turn-navigation.md'
  const upload = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: '# One\nnavmarker authorized\n# Two\nothertext',
  })
  assert.equal(upload.status, 201)
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => request.rid, undefined, () => request)
  t.after(() => client.stop())
  const use = args => client.documents(agent, f.signal, args, undefined, false)
  const query = { query: 'navmarker', required_terms: ['navmarker'] }
  const [a, b] = await Promise.all([use(query), use(query)])
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a)
  assert.deepEqual([a.data.documents[0].document, b.data.documents[0].document].sort(), [1, 2])
  assert.equal(a.data.matches.length, 0)
  assert.equal((await use(query)).status, 'search_limit_reached')
  assert.equal(await use(undefined), true)
  assert.equal((await use({ action: 'read', document: 1 })).data.matches.length, 1)
  assert.equal((await use({ action: 'grep', document: 2, query: 'othertext' })).status, 'empty')
  assert.equal((await use({ action: 'locate', document: 2 })).data.matches[0].filename, filename)
  assert.equal((await use({ action: 'locate', document: 2, query: 'authorized' })).data.matches[0].chunk, 1)
  assert.equal((await use({ action: 'locate', document: 2, query: 'othertext' })).status, 'empty')
  assert.equal((await use({ action: 'locate', document: 2, query: 'word', start_chunk: 2 })).status, 'invalid_arguments')
  const grep = { action: 'grep', document: 2, query: 'authorized', required_terms: ['authorized'] }
  assert.equal((await use(grep)).status, 'ok')
  assert.equal((await use({ ...grep, query: 'othertext', required_terms: ['othertext'] })).status, 'empty')
  assert.equal((await use({ ...grep, required_terms: ['mismatch'] })).status, 'invalid_arguments')
  assert.equal((await use({ ...grep, document: 3 })).status, 'scope_denied')
  assert.equal((await use(query)).status, 'search_limit_reached')
  assert.equal((await use({ action: 'read', document: 3 })).status, 'scope_denied')
  request = await select()
  assert.equal((await use({ action: 'read', document: 1 })).status, 'scope_denied')
})

test('Document grep resumes at the first unseen match within the original filters', async t => {
  const f = await fixture(t)
  const sid = randomUUID(), rid = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api('/session-library-bindings/' + sid, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api('/knowledge/sessions/' + sid + '/prompts/' + rid, 'PUT')
  const upload = await fetch(origin + '/knowledge/documents?filename=grep-cursor.md', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
    body: ['retry', 'retry', 'retry', 'irrelevant', 'retry', 'retry'].map((line, i) =>
      '# Section ' + i + '\n' + (i === 4 ? '' : 'pagefixture ') + line).join('\n'),
  })
  assert.equal(upload.status, 201)
  const request = { rid }, agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => rid, undefined, () => request)
  t.after(() => client.stop())
  const use = args => client.documents(agent, f.signal, args, undefined, false)
  const search = { query: 'pagefixture', required_terms: ['pagefixture'] }
  await use(search)
  await use(search)
  const grep = { action: 'grep', document: 2, query: 'retry' }
  const first = await use(grep)
  assert.deepEqual(first.data.matches.map(m => m.chunk), [1, 2, 3])
  assert.equal(first.data.next_chunk, 6)
  const last = await use({ ...grep, start_chunk: first.data.next_chunk })
  assert.deepEqual(last.data.matches.map(m => m.chunk), [6])
  assert.equal(last.data.next_chunk, null)
})

test('Knowledge offers one translated lookup per selected prompt, even with parallel callers', async t => {
  const f = await fixture(t)
  const sid = randomUUID()
  await api(`/session-library-bindings/${sid}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const newPrompt = () => knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  let scope = newPrompt()
  await api(`/knowledge/sessions/${sid}/prompts/${scope}`, 'PUT')
  for (const [name, body] of [['retry-scope-en.txt', 'The narwhal timeout is 12 seconds.'], ['retry-scope-zh.txt', '白鲸等待上限为十秒。']]) {
    const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename: name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    })
    assert.equal(response.status, 201, await response.text())
  }
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope)
  t.after(() => client.stop())
  const lookup = (q, translated = false) => client.knowledge(agent, f.signal, q, translated)
  assert.equal((await lookup('白鲸', true)).status, 'invalid_arguments')
  const related = await lookup('narwhal timeout')
  assert.equal(related.status, 'ok')
  assert.deepEqual(related.data.cross_language, { available: 'zh' })
  assert.equal((await lookup('narwhal', true)).status, 'invalid_arguments')
  const parallel = await Promise.all([lookup('白鲸', true), lookup('白鲸', true)])
  assert.deepEqual(parallel.map(row => row.status).sort(), ['invalid_arguments', 'ok'])
  const hit = parallel.find(row => row.status === 'ok')
  assert.deepEqual(hit.data.cross_language, { performed: 'zh' })
  assert.equal(hit.data.matches[0].filename, 'retry-scope-zh.txt')
  assert.equal((await lookup('narwhal timeout')).data.cross_language, undefined)
  scope = newPrompt()
  assert.equal(await client.knowledge(agent, f.signal), false)
  await api(`/knowledge/sessions/${sid}/prompts/${scope}`, 'PUT')
  const empty = await lookup('白鲸额外手册条件')
  assert.equal(empty.status, 'empty')
  assert.deepEqual(empty.data.cross_language, { available: 'en' })
  assert.deepEqual((await lookup('narwhal timeout', true)).data.cross_language, { performed: 'en' })

  scope = newPrompt()
  await api(`/knowledge/sessions/${sid}/prompts/${scope}`, 'PUT')
  const requiredLookup = (q, translated, terms) => client.knowledge(agent, f.signal, q, translated, 'keyword', undefined, 'search', terms)
  const englishOnly = await requiredLookup('narwhal timeout', false, ['retry-scope-en'])
  assert.equal(englishOnly.status, 'ok')
  assert.equal(englishOnly.data.cross_language, undefined)
  assert.deepEqual((await requiredLookup('narwhal timeout', false, ['retry-scope'])).data.cross_language, { available: 'zh' })
  assert.equal((await lookup('白鲸', true)).status, 'invalid_arguments')
  assert.equal((await requiredLookup('白鲸', true, ['ＲＥＴＲＹ－ＳＣＯＰＥ－ＥＮ'])).status, 'invalid_arguments')
  const translated = await requiredLookup('白鲸', true, ['ＲＥＴＲＹ－ＳＣＯＰＥ'])
  assert.equal(translated.status, 'ok')
  assert.equal(translated.data.matches[0].filename, 'retry-scope-zh.txt')
})

test('Knowledge reports keyword coverage to the model through the native tool', async t => {
  const f = await fixture(t)
  const filename = 'coverage-agent.txt', query = 'ravenstone recovery expiry'
  const document = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'The ravenstone recovery takes 17 seconds.',
  })
  assert.equal(document.status, 201, await document.text())

  const ctx = new Context(), received = [], errors = []
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const replies = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith('coverage-'))
      if (replies.length) {
        received.push(...replies.map(reply => JSON.parse(reply.content[0].text)))
        yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const knowledge = request.tools.find(tool => tool.name === 'knowledge_search')
      assert.deepEqual(knowledge?.parameters.properties.mode.enum, ['keyword', 'vector'])
      assert.doesNotMatch(knowledge.description, /different APIs or products, keep their search terms separate/)
      assert.equal(knowledge.parameters.properties.required_terms.items.type, 'string')
      for (let index = 0; index < 3; index++) {
        const args = index === 0 ? { query } : {
          query: query.split(' ').map(word => `\`${word}\``).join(' '),
          required_terms: [index === 1 ? 'coverage-agent' : 'unpublished-manual'],
        }
        const block = { type: 'tool-call', id: `coverage-${index}`, name: 'knowledge_search', arguments: JSON.stringify(args) }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeVectorSearch: true }).await()
  const id = SessionId(randomUUID()), rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api(`/session-library-bindings/${id}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(`/knowledge/sessions/${id}/prompts/${rpcId}`, 'PUT')
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: query }] }))
  await handle.agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.equal(received.length, 3, 'default configuration keeps all three searches')
  assert.deepEqual(received.map(result => result.status).sort(), ['empty', 'ok', 'ok'])
  const result = received.find(result => result.status === 'ok')
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.data.matches.map(hit => hit.filename), [filename])
  const combined = process.env.MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH === '1'
  assert.equal(result.data.retrieval.mode, combined ? 'multi_term_coverage' : 'single_term')
  assert.equal(result.data.retrieval.term, combined ? undefined : 'ravenstone')
  assert.match(result.data.retrieval.note, /directly supports the answer/)
})

test('Two-layer Knowledge only forwards literal filters requested in the current user message', async t => {
  const f = await fixture(t), ctx = new Context(), errors = [], seen = []
  const sid = SessionId('session-' + randomUUID())
  const originalFetch = globalThis.fetch
  let current, last
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input)
    if (url.pathname.startsWith('/knowledge/sessions/' + sid + '/') && url.pathname.endsWith('/documents')) {
      seen.push({ query: url.searchParams.get('q'), terms: url.searchParams.getAll('required_term'),
        release: url.searchParams.get('source_release') })
      return Response.json({ documents: [], vector_status: 'empty' })
    }
    return originalFetch(input, options)
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const reply = request.messages.findLast(message => message.role === 'tool' && message.toolCallId === current.id)
      if (reply) {
        last = JSON.parse(reply.content[0].text)
        yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const block = { type: 'tool-call', id: current.id, name: 'knowledge_search',
        arguments: JSON.stringify({ query: current.query, required_terms: current.terms }) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeDocumentSearch: true, knowledgeSearchBudget: true }).await()
  await api('/session-library-bindings/' + sid, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const handle = await ctx.agents.create({ sessionId: sid, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  const cases = [
    ['把 `sync.Pool` 设为必含词', ['sync.Pool'], ['sync.Pool']],
    ['sync.Pool 保证对象一直留存吗？', ['sync.Pool'], []],
    ['巡演回来，车停着付的钱和走高速付的钱能合在一行吗？', ['停车费', '高速'], []],
    ['按 PostgreSQL 17 文档，40001 该怎么处理？', ['40001'], [], '17'],
    ['按 PostgreSQL 17 文档，必含词：40001', ['40001'], ['40001'], '17'],
    ['Results must include Tenant Ledger and product_id.', ['Tenant Ledger', 'product_id'], ['Tenant Ledger', 'product_id']],
    ['不要把 sync.Pool 设为必含词', ['sync.Pool'], []],
    ['必含词：sync.Pool', ['Pool'], null],
    ['必含词：停车收据', ['停车费'], null],
  ]
  for (const [question, terms, expected, release = null] of cases) {
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    current = { id: randomUUID(), query: 'lookup ' + terms.join(' '), terms }
    last = undefined
    seen.length = 0
    await api('/knowledge/sessions/' + sid + '/prompts/' + rpcId, 'PUT')
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: question }] }))
    await handle.agent.whenIdle()
    assert.deepEqual(errors, [])
    assert.deepEqual(seen, expected === null ? [] : [{ query: current.query, terms: expected, release }], question)
    assert.equal(last.status, expected === null ? 'invalid_arguments' : 'empty', question)
  }
})

test('Knowledge automatically spends one remaining search on semantic recall after a natural keyword miss', async t => {
  const f = await fixture(t), ctx = new Context(), searches = [], observed = [], errors = []
  const sid = SessionId(randomUUID()), natural = 'how do we separate tenant data'
  const vectorHit = { filename: 'cache.txt', citation_id: 'fixture', text: 'Each account uses an isolated cache namespace.' }
  const originalFetch = globalThis.fetch
  let current
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input)
    if (url.pathname === '/knowledge/vector-status') return Response.json({ status: current.ready ? 'ready' : 'unavailable' })
    if (url.pathname.startsWith(`/knowledge/sessions/${sid}/prompts/`) && url.pathname.endsWith('/search')) {
      const mode = url.searchParams.get('mode') ?? 'keyword'
      searches.push({ mode, release: url.searchParams.get('source_release'), required: url.searchParams.getAll('required_term') })
      const source_scope = current.release ? { source_product: 'postgresql', source_release: current.release, status: 'present' } : undefined
      if (mode === 'vector') return Response.json({ matches: [{ ...vectorHit, ...source_scope }], retrieval: { mode }, source_scope })
      return Response.json({ matches: [], retrieval: { mode: 'empty' }, source_scope, language_hints: current.language ? ['zh'] : [] })
    }
    return originalFetch(input, options)
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const reply = request.messages.findLast(message => message.role === 'tool' && message.toolCallId === current.id)
      if (reply) {
        observed.push({ value: JSON.parse(reply.content[0].text), tool: !!request.tools?.some(tool => tool.name === 'knowledge_search') })
        yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const block = { type: 'tool-call', id: current.id, name: 'knowledge_search', arguments: JSON.stringify(current.args) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeSearchBudget: true, knowledgeVectorSearch: true }).await()
  await api(`/session-library-bindings/${sid}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const handle = await ctx.agents.create({ sessionId: sid, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))

  const cases = [
    { id: 'natural', args: { query: natural }, ready: true, expected: ['keyword', 'vector'] },
    { id: 'exact', args: { query: 'CACHE_TENANT_MISSING' }, ready: true, expected: ['keyword'] },
    { id: 'required', args: { query: natural, required_terms: ['Tenant ledger'] }, ready: true, expected: ['keyword'] },
    { id: 'required-in-question', args: { query: natural }, question: '查租户隔离方法，必含词是租户账本', ready: true, expected: ['keyword'] },
    { id: 'language', args: { query: natural }, ready: true, language: true, expected: ['keyword'] },
    { id: 'unavailable', args: { query: natural }, ready: false, expected: ['keyword'] },
    { id: 'release', args: { query: natural }, question: '按 PostgreSQL 17 文档查租户数据怎么隔离', release: '17', ready: true,
      expected: ['keyword', 'vector'] },
    { id: 'comparison', args: { query: natural, source_product: 'postgresql', source_release: '17' },
      question: '比较 PostgreSQL 16 和 PostgreSQL 17 文档的租户数据隔离方法', release: '17', ready: true, expected: ['keyword'] },
  ]
  for (const row of cases) {
    current = row
    searches.length = 0
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    await api(`/knowledge/sessions/${sid}/prompts/${rpcId}`, 'PUT')
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: row.question ?? row.args.query }] }))
    await handle.agent.whenIdle()
    assert.deepEqual(errors, [])
    assert.deepEqual(searches.map(item => item.mode), row.expected)
    assert.deepEqual(searches.map(item => item.release), row.expected.map(() => row.release ?? null))
    assert.deepEqual(searches[0].required, row.args.required_terms ?? [])
    assert.equal(observed.at(-1).value.status, row.expected.length === 2 ? 'ok' : 'empty')
    assert.equal(observed.at(-1).tool, row.expected.length === 1, 'semantic fallback is the second actual search')
  }
})

test('Knowledge forwards verified Go heading citations for standalone lookups', async t => {
  const f = await fixture(t)
  const sid = randomUUID(), scope = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api(`/session-library-bindings/${sid}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(`/knowledge/sessions/${sid}/prompts/${scope}`, 'PUT')
  const filename = 'go-dock-1.777.md'
  const params = new URLSearchParams({ filename, source_product: 'go', source_release: '1.777' })
  const upload = await fetch(origin + '/knowledge/documents?' + params, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: '# Package dock\n## type Rudder\nA steering handle.',
  })
  assert.equal(upload.status, 201, await upload.clone().text())

  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope)
  t.after(() => client.stop())
  const source = { product: 'go', release: '1.777' }
  const combined = process.env.MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH === '1'
  const wide = await client.knowledge(agent, f.signal, 'What is *dock.Rudder?', false, 'keyword', source)
  assert.equal(wide.status, combined ? 'ok' : 'empty')
  const output = await client.knowledge(agent, f.signal, 'dock.Rudder', false, 'keyword', source)
  assert.equal(output.status, 'ok')
  assert.equal(output.data.matches.length, 1)
  const [hit] = output.data.matches
  assert.equal(hit.filename, filename)
  assert.equal(output.data.retrieval.mode, 'api_heading')
  assert.equal(output.data.retrieval.heading_citation_id, hit.citation_id)
  assert.match(output.data.retrieval.note, /directly supports the answer/)
  const lowercase = await client.knowledge(agent, f.signal, 'dock.rudder', false, 'keyword', source)
  assert.equal(lowercase.status, 'ok')
  assert.deepEqual(lowercase.data.matches, [hit])

  const reference = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename: 'rudder-reference.txt',
    source_product: 'go', source_release: '1.777' }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'The example uses dock.Rudder.',
  })
  assert.equal(reference.status, 201, await reference.text())
  const exact = await client.knowledge(agent, f.signal, 'dock.Rudder', false, 'keyword', source)
  assert.equal(exact.status, 'ok')
  assert.deepEqual(exact.data.matches.map(match => match.filename), combined ? ['rudder-reference.txt', filename] : ['rudder-reference.txt'])
  assert.equal(exact.data.retrieval.mode, 'exact')
  assert.equal(exact.data.retrieval.heading_citation_id, combined ? hit.citation_id : undefined)
})

test('Knowledge forwards first-ranked edition headings without a reserved final citation', async t => {
  const f = await fixture(t)
  const sid = randomUUID(), scope = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api(`/session-library-bindings/${sid}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(`/knowledge/sessions/${sid}/prompts/${scope}`, 'PUT')
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope)
  t.after(() => client.stop())

  const fixtures = [
    { product: 'go', release: '1.778', query: 'Waypoint', heading: 'func Waypoint' },
    { product: 'postgresql', release: '177', query: 'Lock Pattern', heading: '13.2.3. Lock Pattern' },
  ]
  for (const { product, release, query, heading } of fixtures) {
    const filename = `${product}-${release}-heading-fixture.md`
    const body = `# Guide\n## Index\nFind ${query} here.\n## Example\nThis mentions ${query}.\n`
      + `## Notes\nMore about ${query}.\n## ${heading}\n${query} is defined here.`
    const upload = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({
      filename, source_product: product, source_release: release,
    }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body })
    assert.equal(upload.status, 201, await upload.clone().text())
    const output = await client.knowledge(agent, f.signal, query, false, 'keyword', { product, release })
    assert.equal(output.status, 'ok')
    assert.equal(output.data.matches.length, 3)
    assert.deepEqual(output.data.retrieval, { mode: 'exact' })
    const [hit] = output.data.matches
    assert.equal(hit.section.split(' / ').at(-1), heading)
    assert.equal(hit.source_release, release)
    assert.deepEqual(await api(`/knowledge/sources/${hit.document_id}/${hit.version}/${hit.chunk}`), hit)
  }
})

test('Knowledge keeps whole ranked passages when multibyte documents exceed the tool byte budget', async t => {
  const f = await fixture(t)
  const sid = randomUUID(), scope = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api('/session-library-bindings/' + sid, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const request = '/knowledge/sessions/' + sid + '/prompts/' + scope
  await api(request, 'PUT')
  for (let index = 0; index < 3; index++) {
    const filename = 'unicode-wire-' + index + '-' + '🧭'.repeat(180) + '.md'
    const text = '# ' + '🧭'.repeat(210) + '\n\nunicodewirebudget ' + '🛰'.repeat(1170)
    const upload = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename,
      source_product: 'go', source_release: '1.25' }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: text,
    })
    assert.equal(upload.status, 201, await upload.clone().text())
  }
  const source = { product: 'go', release: '1.25' }
  const query = 'unicodewirebudget'
  const backend = await api(request + '/search?' + new URLSearchParams({ q: query, fallback: 'true',
    source_product: source.product, source_release: source.release }))
  assert.equal(backend.matches.length, 3)
  assert.ok(Buffer.byteLength(JSON.stringify(backend.matches)) > MAX_OUTPUT_BYTES)
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope)
  t.after(() => client.stop())
  const output = await client.knowledge(agent, f.signal, query, false, 'keyword', source)
  assert.equal(output.status, 'ok')
  assert.equal(output.truncated, true)
  assert.equal(output.data.omitted_matches, 1)
  assert.deepEqual(output.data.matches, backend.matches.slice(0, 2))
  assert.deepEqual(output.data.source_scope, backend.source_scope)
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= MAX_OUTPUT_BYTES)
  const strict = await client.knowledge(agent, f.signal, query, false, 'keyword', source, 'reference')
  assert.equal(strict.status, 'budget_exceeded')

  const original = globalThis.fetch
  const heading = backend.matches.at(-1)
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await original(url, options)
    if (new URL(url).pathname !== request + '/search') return response
    const data = await response.json()
    return Response.json({ ...data, retrieval: { mode: 'exact', heading_citation_id: heading.citation_id } })
  })
  const withHeading = await client.knowledge(agent, f.signal, query, false, 'keyword', source)
  assert.equal(withHeading.status, 'ok')
  assert.equal(withHeading.truncated, true)
  assert.deepEqual(withHeading.data.matches, [backend.matches[0], heading])
  assert.equal(withHeading.data.retrieval.heading_citation_id, heading.citation_id)

  // A full syntax result must not displace either of the original passages on the wire.
  const pg = { product: 'postgresql', release: '177' }
  const matches = backend.matches.map(hit => ({ ...hit, source_product: pg.product, source_release: pg.release }))
  const rendered = { matches, source_scope: { source_product: pg.product, source_release: pg.release, status: 'present' },
    retrieval: { mode: 'sql_syntax', original: { mode: 'exact' }, syntax_citation_id: matches.at(-1).citation_id } }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname !== request + '/search') return original(url, options)
    if (target.searchParams.has('sql_syntax')) return Response.json(rendered)
    return Response.json({ ...rendered, retrieval: { mode: 'empty' }, matches: [] })
  })
  const lookup = required => client.knowledge(agent, f.signal, 'UPDATE syntax', false, 'keyword', pg, 'search',
    required, false, undefined, { sqlSyntax: 'fill' })
  const trimmed = await lookup()
  assert.equal(trimmed.status, 'ok')
  assert.deepEqual(trimmed.data.matches, matches.slice(0, 2))
  assert.deepEqual(trimmed.data.retrieval, { mode: 'exact' })
  rendered.retrieval.syntax_citation_id = 'not-the-last-passage'
  assert.equal((await lookup()).status, 'unavailable')
  assert.equal((await lookup(['required'])).status, 'empty')
})

test('Knowledge pins the requested source release in the native tool and keeps document revisions distinct', { timeout: 30000 }, async t => {
  const f = await fixture(t)
  const uploads = [['guide-old-release.txt', 'postgresql', '16', 'MERGE WHEN uses the old fixture.'],
    ['guide-current-release.txt', 'postgresql', '17', 'MERGE WHEN uses the current fixture.'],
    ['guide-go-release.txt', 'go', '1.25', 'WaitGroup Go is available in this fixture.'],
    ['guide-gin-release.txt', 'gin', '1.10', 'The Cedar Hook runs the test middleware.']]
  for (const [filename, product, release, body] of uploads) {
    const query = new URLSearchParams({ filename, source_product: product, source_release: release })
    const response = await serveKnowledge(new Request('http://localhost/?' + query, { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' }, body }), new URL(origin))
    assert.equal(response.status, 201, await response.clone().text())
    const document = await response.json()
    assert.equal(document.source_release, release)
    assert.equal(document.current_version, 1)
  }

  const single = '按 PostgreSQL 17 文档，MERGE WHEN 如何处理？'
  const comparison = '比较 PostgreSQL 16 和 17 的 MERGE WHEN。'
  const syntax = '按 PostgreSQL 17 文档，UPDATE 的语法是什么？'
  const missing = '按 PostgreSQL 18 手册，MERGE WHEN 如何处理？'
  const prefixMissing = '查 Go 1.2 文档中的 WaitGroup.Go。'
  const compatibility = '按 Gin 文档查 Cedar Hook。它兼容 Go 1.20 吗？'

  const ctx = new Context(), received = new Map(), dispatched = [], errors = []
  const goClues = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      dispatched.push([target.searchParams.get('q'), target.searchParams.get('source_product'), target.searchParams.get('source_release')])
      goClues.push(target.searchParams.get('go_context'))
    }
    return original(url, options)
  })
  const query = { query: 'MERGE WHEN' }
  const edition = release => ({ ...query, source_product: 'postgresql', source_release: release })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
      const question = user.content[0].text
      const previous = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith(user.id + ':'))
        .map(message => JSON.parse(message.content[0].text))
      received.set(question, previous)
      let calls = []
      if (previous.length === 0) {
        const tool = request.tools.find(tool => tool.name === 'knowledge_search')
        assert.match(tool.description, /automatically applies a single requested document edition\. Omit both source_product and source_release/)
        assert.match(tool.parameters.properties.query.description, /at most 12 distinct space-separated terms/)
        for (const field of ['source_product', 'source_release']) {
          assert.match(tool.parameters.properties[field].description, /omit both for a single requested edition/)
        }
        const runtime = request.messages.findLast(message => message.source?.kind === 'runtime-context').content[0].text
        if (question === single) {
          assert.match(runtime, /automatically uses the requested document edition postgresql 17/)
          assert.match(runtime, /omit both source_product and source_release, including on follow-up searches/)
        } else if (question === comparison) {
          assert.match(runtime, /Run one lookup per intended release using source_product and source_release/)
        }
        calls = question === single ? [edition('16'), { ...query, source_release: '17' },
          { ...query, mode: 'vector', cross_language: true }, { query: '无法命中的稀有事实' }]
          : question === syntax ? [{ query: 'syntax specialphrase UPDATE', required_terms: ['UPDATE'] }]
          : question === comparison ? [query, edition('16'), edition('17')]
          : question === compatibility ? [{ query: 'Cedar Hook', source_product: 'go', source_release: '1.20' }]
          : question === prefixMissing ? [{ query: 'WaitGroup Go' }] : [query]
      } else if (question === single && previous.length === 4) {
        assert.equal(previous.at(-1).data.cross_language.available, 'en')
        calls = [{ ...query, cross_language: true }]
      }
      if (calls.length) {
        for (const [index, args] of calls.entries()) {
          const block = { type: 'tool-call', id: `${user.id}:${previous.length}-${index}`, name: 'knowledge_search', arguments: JSON.stringify(args) }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeSearchBudget: true, knowledgeVectorSearch: true,
    knowledgePostgresSyntax: 'reserve' }).await()
  const id = SessionId(randomUUID())
  await api(`/session-library-bindings/${id}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  for (const question of [single, comparison, missing, prefixMissing, compatibility]) {
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    await api(`/knowledge/sessions/${id}/prompts/${rpcId}`, 'PUT')
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: question }] }))
    await handle.agent.whenIdle()
  }
  assert.deepEqual(errors, [])
  const singleReplies = received.get(single)
  assert.deepEqual(singleReplies.map(item => item.status), ['invalid_arguments', 'invalid_arguments', 'invalid_arguments', 'empty', 'ok'])
  assert.match(singleReplies[1].data.note, /Omit both source_product and source_release/)
  assert.deepEqual(singleReplies[1].data.allowed_source_releases, [{ product: 'postgresql', release: '17' }])
  assert.deepEqual(singleReplies.at(-1).data.matches.map(hit => [hit.source_release, hit.version]), [['17', 1]])
  assert.deepEqual(singleReplies.at(-1).data.cross_language, { performed: 'en' })
  const compared = received.get(comparison)
  assert.deepEqual(compared.map(item => item.status), ['invalid_arguments', 'ok', 'ok'])
  assert.deepEqual(compared.slice(1).map(item => item.data.matches.map(hit => hit.source_release)), [['16'], ['17']])
  for (const question of [missing, prefixMissing]) {
    const [reply] = received.get(question)
    assert.equal(reply.status, 'source_version_missing')
    assert.deepEqual(reply.data.matches, [])
  }
  assert.deepEqual(dispatched.slice(0, 2), [['无法命中的稀有事实', 'postgresql', '17'], ['MERGE WHEN', 'postgresql', '17']])
  assert.deepEqual(dispatched.slice(2, 4).map(item => item[2]).sort(), ['16', '17'])
  const [compatible] = received.get(compatibility)
  assert.equal(compatible.status, 'ok')
  assert.deepEqual(compatible.data.matches.map(hit => [hit.source_product, hit.source_release]), [['gin', '1.10']])
  assert.equal(compatible.data.source_scope, undefined)
  assert.deepEqual(dispatched.slice(4), [['MERGE WHEN', 'postgresql', '18'], ['WaitGroup Go', 'go', '1.2'], ['Cedar Hook', null, null]])
  assert.deepEqual(goClues.slice(0, 5), [null, null, null, null, null])
  assert.equal(goClues[5], 'Go WaitGroup.Go')
  const filename = 'unrelated-name.md'
  const grammar = '# Command\n## Synopsis\n```sql\nUPDATE relation SET value\n```\n## Notes\nUPDATE syntax specialphrase'
  const upload = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({
    filename, source_product: 'postgresql', source_release: '17',
  }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: grammar })
  assert.equal(upload.status, 201)
  const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  await api(`/knowledge/sessions/${id}/prompts/${rpcId}`, 'PUT')
  handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: syntax }] }))
  await handle.agent.whenIdle()
  assert.deepEqual(errors, [])
  const [reply] = received.get(syntax)
  assert.equal(reply.status, 'ok')
  assert.equal(reply.data.retrieval.mode, 'sql_syntax')
  assert.equal(reply.data.retrieval.original.mode, 'exact')
  assert.deepEqual(reply.data.matches.map(hit => hit.section), ['Command / Notes', 'Command / Synopsis'])
  assert.equal(reply.data.retrieval.syntax_citation_id, reply.data.matches[1].citation_id)
})

test('Knowledge native finalization repairs only marker replies and falls back after one supplemental call', { timeout: 20000 }, async t => {
  const f = await fixture(t)
  const term = 'finalization-example-wren'
  const labels = { source_product: 'go', source_release: '1.25' }
  const document = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename: term + '.txt', ...labels }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: term + ' is set to 29 seconds.',
  })
  assert.equal(document.status, 201, await document.clone().text())
  const documentId = (await document.json()).id
  for (const [filename, body] of [['finalization-directory.txt', 'Aviation room has reference ZM-413.'],
    ['finalization-detail.txt', 'Reference ZM-413 sets a timeout of 29 seconds.']]) {
    const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    })
    assert.equal(response.status, 201, await response.text())
  }
  const reviseDocument = async version => {
    const params = new URLSearchParams({ filename: term + '.txt', document_id: documentId, expected_version: version, ...labels })
    const response = await fetch(origin + '/knowledge/documents?' + params, { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' }, body: `${term} is set to 29 seconds. Revision marker ${version}.` })
    assert.equal(response.status, 201, await response.text())
  }

  const ctx = new Context(), observations = [], auxiliary = [], errors = []
  const markers = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="glob">*</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
  const initialUsage = { inputTokens: 8, outputTokens: 5, totalTokens: 13 }
  const extraUsage = { inputTokens: 12, outputTokens: 7, totalTokens: 19 }
  const supplementalStarted = Promise.withResolvers()
  let outcome = 'normal'
  const originalInfo = console.info
  t.mock.method(console, 'info', (tag, ...args) => {
    if (tag === '[asterism-knowledge-finalization]') observations.push(args[0])
    else originalInfo(tag, ...args)
  })

  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor, LlmRuntime]) {
    await ctx.plugin(module).await()
  }
  class FixtureAdapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model } }
    async *stream(request) {
      if (request.purpose === finalizationPurpose) {
        const input = JSON.parse(request.messages[0].content[0].text)
        auxiliary.push({ input, model: request.model, tools: request.tools })
        if (outcome === 'cancelled') {
          supplementalStarted.resolve()
          await wait(5000, undefined, { signal: request.signal })
        }
        if (outcome === 'changes-during-reply') await reviseDocument(2)
        const alternatives = { fails: markers, 'uncited-answer': 'The timeout is 137 seconds.', insufficient: 'INSUFFICIENT_EVIDENCE' }
        const answer = alternatives[outcome] ?? `The timeout is 29 seconds (${input.passages[0].citation_id}).`
        yield { type: 'text-delta', index: 0, text: answer }
        yield { type: 'usage', usage: extraUsage }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const reference = request.tools?.some(tool => tool.name === 'knowledge_follow_reference')
      if (reference || request.tools?.some(tool => tool.name === 'knowledge_search')) {
        for (let index = 0; index < (reference ? 1 : 2); index++) {
          const query = outcome === 'no-evidence' ? 'nonexistent-quiet-albatross' : term
          const block = { type: 'tool-call', id: randomUUID(), name: reference ? 'knowledge_follow_reference' : 'knowledge_search',
            arguments: JSON.stringify(reference ? {} : { query }) }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const answer = outcome === 'normal' ? 'Normal answer.'
        : outcome === 'mixed-text' ? `${markers}\nThe response also contains normal text.` : markers
      if (outcome === 'changes-before-reply') await reviseDocument(1)
      yield { type: 'text-delta', index: 0, text: answer.slice(0, 6) }
      yield { type: 'text-delta', index: 0, text: answer.slice(6) }
      yield { type: 'usage', usage: initialUsage }
      yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { fixture: true } } }
    }
  }
  ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeSearchBudget: true, knowledgeFinalization: true }).await()
  ctx.on('agent/error', ({ error }) => errors.push(error))
  const id = SessionId(randomUUID())
  await api('/session-library-bindings/' + id, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })

  const ask = async (label, question = `Find ${label} timeout.`) => {
    outcome = label
    const rpcId = label === 'plain' ? randomUUID() : knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    if (label !== 'plain') await api(`/knowledge/sessions/${id}/prompts/${rpcId}`, 'PUT')
    const count = handle.agent.session.snapshotEvents().length
    const content = [{ type: 'text', text: question }]
    if (label === 'reference') content.push({ type: 'text', text: knowledgeReferenceLabel + 'Aviation room' })
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content }))
    await handle.agent.whenIdle()
    assert.deepEqual(errors, [])
    const events = handle.agent.session.snapshotEvents().slice(count)
    assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, label === 'cancelled' ? 'aborted' : 'completed')
    return { assistant: events.findLast(event => event.type === 'assistant/message').data,
      tools: events.filter(event => event.type === 'tool/result').length }
  }
  const normal = await ask('normal')
  assert.equal(normal.assistant.message.content[0].text, 'Normal answer.')
  assert.equal(normal.tools, 2)
  assert.equal(observations.length, 0)
  assert.equal(auxiliary.length, 0)

  const mixed = await ask('mixed-text')
  assert.equal(mixed.assistant.message.content[0].text, `${markers}\nThe response also contains normal text.`)
  assert.equal(mixed.tools, 2)
  assert.equal(observations.length, 0)
  assert.equal(auxiliary.length, 0)

  const repaired = await ask('repairs')
  assert.match(repaired.assistant.message.content[0].text, /29 seconds/)
  assert.equal(repaired.tools, 2)
  assert.equal(auxiliary.length, 1)
  assert.equal(auxiliary[0].model, 'fixture')
  assert.equal(auxiliary[0].tools?.length ?? 0, 0)
  assert.equal(auxiliary[0].input.passages.length, 1)
  assert.match(auxiliary[0].input.passages[0].text, /29 seconds/)
  assert.equal(auxiliary[0].input.question, 'Find repairs timeout.')
  assert.deepEqual(repaired.assistant.usage, initialUsage)
  assert.deepEqual(observations[0].supplementalUsage, extraUsage)

  const failed = await ask('fails')
  assert.match(failed.assistant.message.content[0].text, /supplemental answer did not complete/)
  assert.ok(failed.assistant.message.content[0].text.includes(auxiliary[1].input.passages[0].citation_id))
  assert.equal(failed.tools, 2)

  const empty = await ask('no-evidence')
  assert.match(empty.assistant.message.content[0].text, /no retrieved passages/)
  assert.equal(auxiliary.length, 2)

  const unselected = await ask('plain')
  assert.equal(unselected.assistant.message.content[0].text, markers)
  assert.equal(unselected.tools, 0)

  const changedBefore = await ask('changes-before-reply')
  assert.match(changedBefore.assistant.message.content[0].text, /current versions/)
  assert.ok(!changedBefore.assistant.message.content[0].text.includes(documentId))
  assert.equal(auxiliary.length, 2)

  const changedDuring = await ask('changes-during-reply')
  assert.match(changedDuring.assistant.message.content[0].text, /current versions/)
  assert.ok(!changedDuring.assistant.message.content[0].text.includes(documentId))
  assert.equal(auxiliary.length, 3)
  assert.deepEqual(observations.map(item => item.status), ['answered', 'no_safe_reply', 'no_evidence',
    'source_version_changed', 'source_version_changed'])
  assert.deepEqual(observations.at(-1).supplementalUsage, extraUsage)

  const scoped = await ask('implicit-release', '请按 Go 1.25 文档说明超时时间。')
  assert.match(scoped.assistant.message.content[0].text, /29 seconds/)
  assert.equal(observations.at(-1).status, 'answered')
  assert.equal(auxiliary.length, 4)
  assert.equal(auxiliary[3].input.passages[0].source_release, '1.25')

  const cancelling = ask('cancelled')
  await supplementalStarted.promise
  handle.agent.cancel({ kind: 'user' })
  const cancelled = await cancelling
  assert.ok(cancelled.assistant.message.content.every(block => block.type !== 'text'))
  assert.equal(auxiliary.length, 5)
  assert.equal((await ask('normal')).assistant.message.content[0].text, 'Normal answer.')
  assert.equal(auxiliary.length, 5)

  const linked = await ask('reference', 'Find the timeout for the selected entry.')
  assert.match(linked.assistant.message.content[0].text, /29 seconds/)
  assert.equal(linked.tools, 1)
  assert.equal(auxiliary.length, 6)
  const linkedEvidence = auxiliary[5].input
  assert.equal(linkedEvidence.reference_status, 'ok')
  assert.deepEqual(linkedEvidence.passages.map(part => part.file), ['finalization-directory.txt', 'finalization-detail.txt'])
  assert.deepEqual(linkedEvidence.passages.map(part => part.reference_part), ['directory', 'detail'])

  const uncited = await ask('uncited-answer')
  assert.match(uncited.assistant.message.content[0].text, /supplemental answer did not complete/)
  assert.doesNotMatch(uncited.assistant.message.content[0].text, /137 seconds/)
  assert.equal(observations.at(-1).status, 'missing_citation')
  const insufficient = await ask('insufficient')
  assert.match(insufficient.assistant.message.content[0].text, /retrieved passages do not answer this question/)
  assert.doesNotMatch(insufficient.assistant.message.content[0].text, /INSUFFICIENT_EVIDENCE/)
  assert.equal(observations.at(-1).status, 'insufficient_evidence')
  assert.equal(auxiliary.length, 8)
})

test('Knowledge budget limits one selected request and restores search on the next turn', { timeout: 20000 }, async t => {
  const f = await fixture(t)
  const term = 'budget-boundary-cassowary'
  const rejectedQuery = 'If any goroutine calls Lock while the lock is already held by one or more readers'
  const heading = await fetch(origin + '/knowledge/documents?filename=go-budget-1.25-sync.md&source_product=go&source_release=1.25', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
    body: '# Package sync\n## type RWMutex\nA waiting writer prevents new readers from acquiring the lock.',
  })
  assert.equal(heading.status, 201, await heading.text())
  const document = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename: term + '.txt' }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: term + ' takes 29 seconds.',
  })
  assert.equal(document.status, 201, await document.text())

  const ctx = new Context(), handles = [], promptIds = new Map(), requests = new Map(), dispatched = [], errors = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      dispatched.push(target.pathname.split('/').at(-2))
    }
    return original(url, options)
  })
  const gates = new Map(['closing', 'mixing', 'cancelled'].map(label => [label, {
    reached: Promise.withResolvers(), resume: Promise.withResolvers(),
  }]))
  t.after(async () => {
    for (const gate of gates.values()) gate.resume.resolve()
    for (const handle of handles) await handle.dispose()
    await ctx.fiber.dispose()
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const label = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user').content[0].text
      const steps = requests.get(label) ?? []
      const results = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith(label + ':'))
      const currentContext = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
      const hint = currentContext?.content.some(block => block.type === 'text' && block.text.includes(KNOWLEDGE_SEARCH_LIMIT_NOTE)) ?? false
      const searchTool = request.tools?.find(tool => tool.name === 'knowledge_search')
      if (searchTool) {
        assert.match(searchTool.description, /different APIs or products, keep their search terms separate/)
        assert.match(searchTool.description, /use that exact identifier alone in one follow-up search\. Copy it verbatim and leave cross_language unset/)
        assert.match(searchTool.description, /Otherwise, if the results lack a direct answer.*check data\.cross_language\.available/)
      }
      steps.push({ tools: request.tools?.map(tool => tool.name) ?? [], results, hint })
      requests.set(label, steps)
      let queries = []
      if (label === 'shorten') {
        if (steps.length === 1) queries = [rejectedQuery]
        if (steps.length === 2) queries = ['sync.RWMutex', term]
      } else if (steps.length === 1 && !['mixed', 'ordinary'].includes(label)) {
        queries = Array(label === 'closing' ? 3 : 2).fill(term)
      }
      if (queries.length) {
        for (const [index, query] of queries.entries()) {
          const call = label === 'shorten' ? `${steps.length}-${index}` : String(index)
          const block = { type: 'tool-call', id: `${label}:${call}`, name: 'knowledge_search', arguments: JSON.stringify({ query }) }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const gate = gates.get(label)
      if (gate) { gate.reached.resolve(); await gate.resume.promise }
      yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(plugin, { sessionLibraries: true, knowledgeSearchBudget: true }).await()
  ctx.tools.register(defineTool({ name: 'unrelated_probe', description: 'Unrelated fixture tool.', parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'unused' }] }, execute: () => 'unused' }))

  ctx.on('agent/error', ({ error }) => errors.push(error))

  async function open() {
    const id = SessionId(randomUUID())
    await api(`/session-library-bindings/${id}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    handles.push(handle)
    return handle.agent
  }
  async function send(agent, label) {
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    promptIds.set(label, rpcId)
    await api(`/knowledge/sessions/${agent.session.id}/prompts/${rpcId}`, 'PUT')
    agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: label }] }))
  }

  const primary = await open(), concurrent = await open()
  await send(primary, 'closing')
  await gates.get('closing').reached.promise
  await send(concurrent, 'concurrent')
  await concurrent.whenIdle()
  assert.equal(primary.status, 'running', 'other session finished while first request was still capped')
  gates.get('closing').resume.resolve()
  await primary.whenIdle()

  await send(primary, 'mixing')
  await gates.get('mixing').reached.promise
  primary.steer(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() },
    content: [{ type: 'text', text: 'mixed' }] }))
  gates.get('mixing').resume.resolve()
  await primary.whenIdle()
  const [mixed] = requests.get('mixed')
  assert.deepEqual(mixed.tools, [])
  assert.equal(mixed.hint, false)

  await send(primary, 'cancelled')
  await gates.get('cancelled').reached.promise
  primary.cancel({ kind: 'user' })
  gates.get('cancelled').resume.resolve()
  await primary.whenIdle()
  assert.equal(primary.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
  primary.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() },
    content: [{ type: 'text', text: 'ordinary' }] }))
  await primary.whenIdle()
  assert.ok(requests.get('ordinary')[0].tools.includes('unrelated_probe'))
  await send(primary, 'next')
  await primary.whenIdle()
  await send(primary, 'shorten')
  await primary.whenIdle()

  const [originalSearch, reformulate, recovered] = requests.get('shorten')
  assert.deepEqual(originalSearch.tools, ['knowledge_search'])
  assert.deepEqual(reformulate.tools, ['knowledge_search'])
  const rejected = JSON.parse(reformulate.results[0].content[0].text)
  assert.equal(rejected.status, 'invalid_arguments')
  assert.match(rejected.data.note, /at most 12 distinct space-separated terms/)
  assert.doesNotMatch(reformulate.results[0].content[0].text, /If any goroutine/)
  assert.deepEqual(recovered.tools, [])
  assert.equal(recovered.hint, true)
  assert.equal(dispatched.filter(id => id === promptIds.get('shorten')).length, 3)
  const repaired = recovered.results.slice(1).map(message => JSON.parse(message.content[0].text))
  assert.deepEqual(repaired.map(item => item.status), ['ok', 'ok'])
  assert.match(repaired[0].data.matches[0].text, /A waiting writer/)
  assert.equal(repaired[1].data.matches[0].text, term + ' takes 29 seconds.')

  for (const label of ['closing', 'concurrent', 'mixing', 'cancelled', 'next']) {
    const steps = requests.get(label)
    assert.equal(steps.length, 2, label)
    const [search, answer] = steps
    assert.deepEqual(search.tools, ['knowledge_search'], label)
    assert.equal(search.hint, false, label)
    assert.deepEqual(answer.tools, [], label)
    assert.equal(answer.hint, true, label)
    assert.equal(dispatched.filter(id => id === promptIds.get(label)).length, 2, label)
    const outputs = answer.results.map(message => JSON.parse(message.content[0].text))
    assert.deepEqual(outputs.map(result => result.status), label === 'closing' ? ['ok', 'ok', 'search_limit_reached'] : ['ok', 'ok'], label)
    assert.deepEqual(outputs.slice(0, 2).map(result => result.data.matches[0].text), [
      term + ' takes 29 seconds.', term + ' takes 29 seconds.',
    ], label)
  }
  assert.deepEqual(errors, [])
})

test('Knowledge empty reply cue only applies to a current request with two normal keyword misses', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  const filename = 'cue-fixture-cassowary.txt'
  const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'cue-fixture-cassowary takes 29 seconds.',
  })
  assert.equal(response.status, 201, await response.text())

  const missing = 'What does the PostgreSQL 99 documentation say about cue fixtures?'
  const first = { query: 'cue-absent-walnut' }, second = { query: 'cue-absent-magnolia' }
  const cases = new Map([
    ['parallel', [[first, second], [second]]],
    ['sequential', [[first], [second]]],
    ['one', [[first]]],
    ['hit', [[first], [{ query: 'cue-fixture-cassowary' }]]],
    [missing, [[first], [second]]],
    ['failure', [[{ query: 'fixture-unavailable' }], [second]]],
    ['recovered', [[{ query: 'fixture-not-found' }], [first], [second]]],
    ['vector', [[first], [{ query: 'fixture-vector-empty', mode: 'vector' }]]],
    ['malformed', [[first], [{ query: 'fixture-unconfirmed-empty' }]]],
    ['over-budget', [[first, second, { query: 'cue-absent-poplar' }], [second]]],
    ['cancelled', [[first], [{ query: 'fixture-await-cancellation' }]]],
    ['resumed', [[first], [second]]],
  ])
  const reached = Promise.withResolvers()
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      const query = target.searchParams.get('q')
      if (query === 'fixture-unavailable') return new Response(null, { status: 503 })
      if (query === 'fixture-not-found') return new Response(null, { status: 404 })
      if (query === 'fixture-vector-empty') return Response.json({ matches: [], retrieval: { mode: 'empty' } })
      if (query === 'fixture-unconfirmed-empty') return Response.json({ matches: [] })
      if (query === 'fixture-await-cancellation') {
        reached.resolve()
        await wait(10000, undefined, { signal: options.signal })
      }
    }
    return original(url, options)
  })

  async function open(cueEnabled) {
    const ctx = new Context(), requests = new Map(), errors = []
    t.after(() => ctx.fiber.dispose())
    ctx.provide('workingDirectory', { get: () => f.directory })
    ctx.provide('memoryhubLibraryBackend', () => origin)
    ctx.provide('llm', { prepareCall(config) {
      return { config, adapterDefaults: {}, async *stream(request) {
        const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
        const label = user.content[0].text
        const steps = requests.get(label) ?? []
        const calls = cases.get(label)[steps.length] ?? []
        const context = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
        const results = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith(user.id + ':'))
          .map(message => JSON.parse(message.content[0].text))
        const contextText = context?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
        assert.match(contextText, /模型知识（未经文档验证）/)
        assert.match(contextText, /Do not infer the user's actual configuration/)
        assert.match(contextText, /When you include model knowledge, end that section with one brief "Search suggestion" \("查询建议" in Chinese\)/)
        assert.match(contextText, /concrete search phrase for verifying the answer/)
        assert.match(contextText, /avoid invented links, document locations, or claims that the lookup was performed/)
        steps.push({ cue: contextText.includes(emptyReplyCue), results })
        requests.set(label, steps)
        for (const [index, args] of calls.entries()) {
          const block = { type: 'tool-call', id: `${user.id}:${steps.length}:${index}`, name: 'knowledge_search',
            arguments: JSON.stringify(args) }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        if (!calls.length) yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
        yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
      } }
    } })
    for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) await ctx.plugin(module).await()
    await ctx.plugin(AgentLoop, { agents: [] }).await()
    await ctx.plugin(plugin, { sessionLibraries: true, knowledgeSearchBudget: true, knowledgeVectorSearch: true,
      ...(cueEnabled && { knowledgeEmptyReplyCue: true }) }).await()
    ctx.on('agent/error', ({ error }) => errors.push(error))
    const id = SessionId(randomUUID())
    await api(`/session-library-bindings/${id}`, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    t.after(() => handle.dispose())
    const { agent } = handle
    return {
      agent, requests, errors,
      async send(label) {
        const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
        await api(`/knowledge/sessions/${id}/prompts/${rpcId}`, 'PUT')
        agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: label }] }))
      },
    }
  }

  const enabled = await open(true)
  for (const label of cases.keys()) {
    await enabled.send(label)
    if (label === 'cancelled') {
      await reached.promise
      enabled.agent.cancel({ kind: 'user' })
    }
    await enabled.agent.whenIdle()
    if (label === 'cancelled') {
      assert.equal(enabled.agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
    }
  }
  assert.deepEqual(enabled.errors, [])
  for (const [label, statuses] of [
    ['parallel', ['empty', 'waiting_for_first_search_result', 'empty']], ['sequential', ['empty', 'empty']], ['one', ['empty']], ['hit', ['empty', 'ok']],
    [missing, ['source_version_missing', 'source_version_missing']], ['failure', ['unavailable', 'empty']],
    ['recovered', ['not_found', 'empty', 'empty']], ['vector', ['empty', 'empty']], ['malformed', ['empty', 'empty']],
    ['over-budget', ['empty', 'waiting_for_first_search_result', 'waiting_for_first_search_result', 'empty']], ['resumed', ['empty', 'empty']],
  ]) {
    const steps = enabled.requests.get(label)
    assert.equal(steps.length, cases.get(label).length + 1, label)
    assert.deepEqual(steps.at(-1).results.map(result => result.status), statuses, label)
    assert.deepEqual(steps.map(step => step.cue), steps.map((_, index) => index === steps.length - 1
      && ['parallel', 'sequential', 'over-budget', 'resumed'].includes(label)), label)
  }
  assert.deepEqual(enabled.requests.get('cancelled').map(step => step.cue), [false, false])

  const defaultOff = await open(false)
  await defaultOff.send('parallel')
  await defaultOff.agent.whenIdle()
  assert.deepEqual(defaultOff.errors, [])
  assert.deepEqual(defaultOff.requests.get('parallel').map(step => step.cue), [false, false, false])
  assert.deepEqual(defaultOff.requests.get('parallel').at(-1).results, enabled.requests.get('parallel').at(-1).results)
})

test('Knowledge dependency prototype reserves a slot for a later native step and admits independent batches', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  const mixed = JSON.parse(readFileSync(new URL('../../../../../evals/cases/knowledge-budget-reservation-mixed.json', import.meta.url), 'utf8'))
  for (const [filename, text] of Object.entries(mixed.documents)) {
    const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: text,
    })
    assert.equal(response.status, 201, await response.text())
  }
  const independent = mixed.cases.find(row => row.kind === 'independent')
  const ambiguous = { ...independent, id: 'ambiguous-reservation', kind: 'ambiguous' }
  const cases = new Map([...mixed.cases, ambiguous].map(row => [row.id, row]))
  const ctx = new Context(), handles = [], requests = new Map(), promptIds = new Map(), dispatched = [], errors = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const target = new URL(url)
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      dispatched.push([target.pathname.split('/').at(-2), target.searchParams.get('q')])
    }
    return original(url, options)
  })
  t.after(async () => {
    for (const handle of handles) await handle.dispose()
    await ctx.fiber.dispose()
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const label = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user').content[0].text
      const row = cases.get(label)
      const steps = requests.get(label) ?? []
      const results = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith(label + ':'))
        .map(message => JSON.parse(message.content[0].text))
      const context = request.messages.findLast(message => message.source?.kind === 'runtime-context')
      const hint = context?.content.some(block => block.type === 'text' && block.text.includes(KNOWLEDGE_SEARCH_LIMIT_NOTE)) ?? false
      const tools = request.tools?.map(tool => tool.name) ?? []
      steps.push({ results, tools, hint })
      requests.set(label, steps)

      const [first, second] = row.preflightQueries
      let calls = []
      if (steps.length === 1) {
        calls = row.kind === 'dependent'
          ? [{ query: 'unobserved-identifier-guess' }, { query: first, reserve_followup: true }]
          : row.preflightQueries.map(query => ({ query, ...(row.kind === 'ambiguous' && { reserve_followup: true }) }))
      } else if (steps.length === 2 && row.kind === 'dependent') {
        const [held, lookup] = results
        assert.equal(held.status, 'waiting_for_first_search_result')
        assert.match(held.note, /without using a search slot/)
        const identifier = lookup.data.matches[0].text.match(/(?:MX-[A-Z0-9]+|sweep\.[a-z0-9]+)/)?.[0]
        assert.equal(identifier, second)
        calls = [{ query: identifier }]
      } else if (steps.length === 2 && row.kind === 'ambiguous') {
        assert.deepEqual(results.map(result => result.status), ['ambiguous_dependency', 'ambiguous_dependency'])
        calls = row.preflightQueries.map(query => ({ query }))
      }
      for (const [index, args] of calls.entries()) {
        const block = { type: 'tool-call', id: label + ':' + steps.length + ':' + index,
          name: 'knowledge_search', arguments: JSON.stringify(args) }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
      }
      if (!calls.length) yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) {
    await ctx.plugin(module).await()
  }
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(dependencyPrototype).await()
  ctx.on('agent/error', ({ error }) => errors.push(error))

  async function open() {
    const id = SessionId(randomUUID())
    await api('/session-library-bindings/' + id, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    handles.push(handle)
    return handle.agent
  }
  async function send(agent, row) {
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    promptIds.set(row.id, rpcId)
    await api('/knowledge/sessions/' + agent.session.id + '/prompts/' + rpcId, 'PUT')
    agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: row.id }] }))
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1).data.reason.kind, 'completed')
  }
  const agents = await Promise.all(mixed.cases.map(() => open()))
  await Promise.all(mixed.cases.map((row, index) => send(agents[index], row)))
  await send(agents[0], ambiguous)

  assert.deepEqual(errors, [])
  for (const row of cases.values()) {
    const steps = requests.get(row.id)
    assert.equal(steps.length, row.kind === 'independent' ? 2 : 3, row.id)
    assert.ok(steps.slice(0, -1).every(step => step.tools.includes('knowledge_search') && !step.hint), row.id)
    const final = steps.at(-1)
    assert.ok(!final.tools.includes('knowledge_search') && final.hint, row.id)
    const retrieved = final.results.filter(result => result.status === 'ok')
    assert.equal(retrieved.length, 2, row.id)
    assert.ok(row.items.every(item => retrieved.some(result => result.data.matches.some(match =>
      match.filename === item.support.filename && match.text.includes(item.support.passage)))), row.id)
    const actualSearches = dispatched.filter(([id]) => id === promptIds.get(row.id)).map(([, query]) => query)
    if (row.kind === 'dependent') assert.deepEqual(actualSearches, row.preflightQueries, row.id)
    else assert.deepEqual(actualSearches.toSorted(), row.preflightQueries.toSorted(), row.id)
  }
})

test('Knowledge reference lookup follows a unique code within one tool call and shares the native budget', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  const documents = {
    'reference-demo-directory.md': '# Reference demo\n## Runway intake\nRunway intake uses configuration RX-42G7.\n\n'
      + '## Mica scrub\nMica scrub uses instruction scrub.7r2.\n\n'
      + '## Unnumbered handoff\nThe unnumbered handoff only has a freeform note.\n\n'
      + '## Conflicting backups\nConflicting backups refer to KB-11A and KB-38C.\n\n'
      + '## Orphan route\nThe orphan route points to QX_81R.',
    'reference-demo-records.md': '# Referenced records\n## RX-42G7\nConfiguration RX-42G7. Throughput: 250 parcels.\n\n'
      + '## scrub.7r2\nInstruction scrub.7r2. Staging folder: amber-dock.',
  }
  for (const [filename, content] of Object.entries(documents)) {
    const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: content,
    })
    assert.equal(response.status, 201, await response.text())
  }
  const lookup = query => ({ name: 'knowledge_follow_reference', query })
  const search = query => ({ name: 'knowledge_search', query })
  const cases = new Map(Object.entries({
    runway: { calls: [search('skip this guess'), lookup('Runway intake')], searches: ['Runway intake', 'RX-42G7'],
      outcomes: ['reference_lookup_owns_batch', 'ok'], identifier: 'RX-42G7', detail: 'Throughput: 250 parcels.' },
    mica: { calls: [lookup('Mica scrub')], searches: ['Mica scrub', 'scrub.7r2'], outcomes: ['ok'],
      identifier: 'scrub.7r2', detail: 'Staging folder: amber-dock.' },
    missing: { calls: [lookup('Unnumbered handoff')], searches: ['Unnumbered handoff', 'Mica scrub'],
      followup: search('Mica scrub'), outcomes: ['reference_not_found'] },
    ambiguous: { calls: [lookup('Conflicting backups')], searches: ['Conflicting backups'],
      outcomes: ['reference_ambiguous'], candidates: ['KB-11A', 'KB-38C'] },
    orphan: { calls: [lookup('Orphan route')], searches: ['Orphan route', 'QX_81R'],
      outcomes: ['reference_unresolved'] },
    duplicate: { calls: [lookup('Runway intake'), lookup('Mica scrub')], searches: [],
      outcomes: ['ambiguous_reference_lookup', 'ambiguous_reference_lookup'] },
    independent: { calls: [search('Runway intake'), search('Mica scrub')], searches: ['Runway intake', 'Mica scrub'],
      outcomes: ['ok', 'ok'] },
  }))
  const ctx = new Context(), handles = [], traces = new Map(), searches = [], errors = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const target = new URL(url)
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      searches.push([target.pathname.split('/').at(-2), target.searchParams.get('q')])
    }
    return original(url, options)
  })
  t.after(async () => {
    for (const handle of handles) await handle.dispose()
    await ctx.fiber.dispose()
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const label = request.messages.findLast(message => message.source?.kind === 'user').content[0].text
      const row = cases.get(label)
      const trace = traces.get(label) ?? []
      const results = request.messages.filter(message => message.role === 'tool' && message.toolCallId.startsWith(label + ':'))
        .map(message => JSON.parse(message.content[0].text))
      trace.push({ results, names: (request.tools ?? []).map(tool => tool.name) })
      traces.set(label, trace)
      const calls = trace.length === 1 ? row.calls : trace.length === 2 && row.followup ? [row.followup] : []
      for (const [index, { name, query }] of calls.entries()) {
        const block = { type: 'tool-call', id: label + ':' + trace.length + ':' + index, name,
          arguments: JSON.stringify({ query }) }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
      }
      if (calls.length === 0) yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
      yield { type: 'finish', reason: { kind: calls.length > 0 ? 'tool-calls' : 'stop' } }
    } }
  } })
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) {
    await ctx.plugin(module).await()
  }
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  await ctx.plugin(dependencyPrototype, { followReferenceLookup: true }).await()
  ctx.on('agent/error', ({ error }) => errors.push(error))

  async function run(label) {
    const id = SessionId(randomUUID())
    const rpcId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    await api('/session-library-bindings/' + id, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    handles.push(handle)
    await api('/knowledge/sessions/' + id + '/prompts/' + rpcId, 'PUT')
    handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: label }] }))
    await handle.agent.whenIdle()
    assert.equal(handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
    return searches.filter(([promptId]) => promptId === rpcId).map(([, query]) => query)
  }

  for (const [label, row] of cases) {
    const dispatched = await run(label)
    if (label === 'independent') assert.deepEqual(dispatched.toSorted(), row.searches.toSorted(), label)
    else assert.deepEqual(dispatched, row.searches, label)
    const trace = traces.get(label)
    assert.equal(trace.length, row.followup ? 3 : 2, label)
    assert.ok(trace[0].names.includes('knowledge_follow_reference'), label)
    assert.deepEqual(trace[1].results.map(result => result.status), row.outcomes, label)
    if (row.identifier) {
      const { data, search_slots_used } = trace[1].results.at(-1)
      assert.equal(search_slots_used, 2, label)
      assert.equal(data.identifier, row.identifier, label)
      assert.ok(data.directory_matches.some(hit => hit.text.includes(row.identifier)), label)
      assert.equal(data.reference_matches.length, 1, label)
      assert.ok(data.reference_matches[0].text.includes(row.detail), label)
      assert.ok(data.reference_matches[0].citation_id, label)
    }
    if (row.candidates) assert.deepEqual(trace[1].results[0].data.candidates, row.candidates, label)
    if (row.followup) {
      assert.equal(trace[1].results[0].search_slots_used, 1, label)
      assert.deepEqual(trace[1].names, ['knowledge_search'], label)
      assert.equal(trace[2].results.at(-1).status, 'ok', label)
    }
    assert.equal(trace.at(-1).names.includes('knowledge_search'), row.searches.length < 2, label)
    assert.equal(trace.at(-1).names.includes('knowledge_follow_reference'), row.searches.length === 0, label)
  }
  assert.deepEqual(errors, [])
})

test('Knowledge product tool follows only the keyword selected for the current authorized message', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  const documentIds = new Map()
  const archived = JSON.parse(readFileSync(new URL('../../../../../evals/cases/knowledge-budget-reservation-mixed.json', import.meta.url), 'utf8'))
  for (const [name, body] of Object.entries({
    ...archived.documents,
    'bay-directory.txt': 'Beacon bay uses configuration BX-71R2.',
    'bay-configuration.txt': 'BX-71R2 transfer limit: 240 records.',
    'bay-ambiguous.txt': 'Ledger bay can use AB-20X or KL-73Z.',
    'zephyr landing.txt': 'Legacy dock uses configuration ZX-68M.',
    'dock-configuration.txt': 'ZX-68M transfer limit: 48 records.',
    'han-directory.txt': '旋翼\n设备使用配置 CA-44Q。',
    'han-configuration.txt': 'CA-44Q 的传输上限为 64 条。',
    'split-paragraph.txt': 'Horizon\n\ncarrier uses configuration DS-54U.',
    'carrier-configuration.txt': 'DS-54U transfer limit: 96 records.',
    'saffron-directory.txt': 'Saffron ledger uses configuration VF-31G.',
    'saffron-obsolete.txt': 'VF-31G transfer limit: 52 records.',
    'saffron-current.txt': 'NM-42K transfer limit: 84 records.',
    'juniper-directory.txt': 'Juniper depot uses configuration FT-63K.',
    'juniper-configuration.txt': 'FT-63K transfer limit: 50 records.',
    'ivory-directory.txt': 'Ivory counter uses configuration AP-14T.',
    'ivory-configuration.txt': 'AP-14T transfer limit: 91 records.',
    'marble-directory.txt': 'Marble shelf uses configuration TH-82F.',
    'marble-configuration.txt': 'TH-82F transfer limit: 73 records.',
    'granite-directory.txt': 'Granite pump entry has no configuration code.\n\nOther devices use configuration GS-20H.',
    'granite-configuration.txt': 'GS-20H transfer limit: 16 records.',
    'silver-directory.md': '## Silver dock\n\nUses configuration FN-84D.',
    'silver-configuration.txt': 'FN-84D transfer limit: 32 records.',
    'larch-directory.txt': 'Larch router uses configuration WY-25H.',
    'larch-configuration.txt': 'WY-25H transfer limit: 64 records.',
    'elm-directory.txt': 'Elm deckyard uses configuration SQ-70P.',
    'elm-configuration.txt': 'SQ-70P transfer limit: 19 records.',
    'oak-directory.txt': '项目Oak relay使用配置 OC-67D。',
    'oak-configuration.txt': 'OC-67D 的阈值为 39 条。',
  })) {
    const response = await fetch(origin + '/knowledge/documents?' + new URLSearchParams({ filename: name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    })
    // Another test in this suite may already have imported the exact archived fixture.
    assert.ok(response.status === 201 || (response.status === 200 && Object.hasOwn(archived.documents, name)),
      await response.clone().text())
    documentIds.set(name, (await response.json()).id)
  }
  const ctx = new Context(), searches = [], steps = [], errors = []
  const approvals = [], completed = [], executed = [], activated = []
  const original = globalThis.fetch
  let scenario, receiptRevoked = false
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (receiptRevoked && target.pathname.startsWith('/knowledge/sessions/') && !target.pathname.endsWith('/search')
      && (options?.method ?? 'GET') === 'GET') return new Response(null, { status: 404 })
    if (scenario?.rejectSource && target.pathname.startsWith('/knowledge/sources/')) {
      return new Response(null, { status: 503 })
    }
    if (scenario?.revokeReceipt && target.pathname.startsWith('/knowledge/sources/')) receiptRevoked = true
    if (target.pathname.startsWith('/knowledge/sessions/') && target.pathname.endsWith('/search')) {
      const query = target.searchParams.get('q')
      searches.push(query)
      if (scenario?.tool === 'knowledge_follow_reference') assert.equal(target.searchParams.has('language_hints'), false, query)
      if (query === 'VF-31G') {
        const filename = 'saffron-directory.txt'
        const replacement = await original(origin + '/knowledge/documents?' + new URLSearchParams({ filename,
          document_id: documentIds.get(filename), expected_version: '1' }), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
          body: 'Saffron ledger now uses configuration NM-42K.',
        })
        assert.equal(replacement.status, 201, await replacement.text())
      }
      if (query === 'TH-82F') {
        const deletion = await original(`${origin}/knowledge/documents/${documentIds.get('marble-directory.txt')}?expected_version=1`,
          { method: 'DELETE' })
        assert.equal(deletion.status, 204, await deletion.text())
      }
      if (query === 'WY-25H') {
        const response = await original(url, options)
        const filename = 'larch-configuration.txt'
        const replacement = await original(origin + '/knowledge/documents?' + new URLSearchParams({ filename,
          document_id: documentIds.get(filename), expected_version: '1' }), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
          body: 'WY-25H transfer limit: 72 records.',
        })
        assert.equal(replacement.status, 201, await replacement.text())
        return response
      }
    }
    return original(url, options)
  })
  ctx.provide('workingDirectory', { get: () => f.directory })
  ctx.provide('memoryhubLibraryBackend', () => origin)
  const workspaceProbe = 'workspace_boundary_probe'
  const localProbe = 'session_local_boundary_probe'
  ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body',
    run() { assert.fail('Knowledge must not dispatch a program.') } })
  class FixtureAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, toolUpdate: model === 'addition-only' ? 'addition-only' : 'in-history' }
    }
    async *stream(request) {
      if (request.model === 'addition-only' && request.tools?.length) {
        assert.ok(request.tools.some(tool => tool.deferLoading !== true), 'An addition-only route rejects all-deferred tools.')
      }
      const tools = (request.tools ?? []).map(tool => tool.name)
      const names = tools.filter(name => name.startsWith('knowledge_'))
      const lastUser = request.messages.findLast(message => message.source?.kind === 'user')
      const toolMessages = request.messages.slice(request.messages.lastIndexOf(lastUser) + 1).filter(message => message.role === 'tool')
      const results = toolMessages.filter(message => !message.isError).map(message => JSON.parse(message.content[0].text))
      const runtime = request.messages.findLast(message => message.source?.kind === 'runtime-context')
      const hint = runtime?.content.some(block => block.type === 'text' && block.text.includes('Call knowledge_follow_reference once')) ?? false
      const evidenceScope = runtime?.content.some(block => block.type === 'text'
        && /preserve the scope, unit and time basis stated in the citation\. If any is unspecified, say so/.test(block.text)
        && block.text.includes('the retrieved passages do not establish the answer')) ?? false
      steps.push({ names, tools, results, hint, evidenceScope, content: lastUser.content, toolHistory: request.toolHistory,
        preservedConversation: request.messages.some(message => message.content.some(block => block.type === 'text' && block.text === 'Workspace warmup.')) })
      const calls = toolMessages.length ? [] : scenario.calls ?? []
      for (const [index, [name, args]] of calls.entries()) {
        const block = { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
      }
      if (!calls.length) yield { type: 'text-delta', index: 0, text: 'Offline answer.' }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    }
  }
  for (const module of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor, LlmRuntime]) {
    await ctx.plugin(module).await()
  }
  ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  // The regular Knowledge path uses its existing defaults. The selected mode has its own two-slot cap.
  await ctx.plugin(plugin, { sessionLibraries: true }).await()
  const probe = name => defineTool({ name, description: 'Offline workspace boundary probe.', parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: '"fixture"' }] },
    execute: () => { executed.push(name); return 'fixture' } })
  ctx.tools.register(probe(workspaceProbe), { when: () => { activated.push(workspaceProbe); return true } })
  ctx.on('tools/pre-execute', (call, next) => { approvals.push(call.name); return next() })
  ctx.on('tools/result', (call, result) => completed.push({ name: call.name, denied: result.isError,
    text: result.content.map(block => block.type === 'text' ? block.text : '').join(' ') }))
  ctx.on('agent/error', ({ error }) => errors.push(error))
  const id = SessionId(randomUUID())
  await api('/session-library-bindings/' + id, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  handle.agent.ctx.tools.register(probe(localProbe), { when: () => { activated.push(localProbe); return true } })
  const ptcId = SessionId(randomUUID())
  await api('/session-library-bindings/' + ptcId, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const ptc = await ctx.agents.create({ sessionId: ptcId, meta: { cwd: f.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  ptc.agent.ctx.tools.setExecutor(new PtcExecutor(ptc.agent.ctx))
  const additionId = SessionId(randomUUID())
  await api('/session-library-bindings/' + additionId, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  const addition = await ctx.agents.create({ sessionId: additionId, meta: { cwd: f.directory },
    agentOptions: { provider: 'fixture', model: 'addition-only' } })
  t.after(async () => { await handle.dispose(); await ptc.dispose(); await addition.dispose(); await ctx.fiber.dispose() })

  const follow = 'knowledge_follow_reference', search = 'knowledge_search'
  const outOfScope = [workspaceProbe, localProbe, 'run_code', 'unknown_boundary_probe', search]
  for (const row of [
    { plain: true, question: 'Workspace warmup.', queries: [] },
    { usePtc: true, plain: true, question: 'Workspace warmup.', queries: [] },
    ...archived.cases.filter(row => row.kind === 'dependent').map(row => ({
      keyword: row.preflightQueries[0], grant: true, tool: follow, calls: [[follow, {}]], queries: row.preflightQueries,
      status: 'ok', slots: 2, detail: row.items[1].support.passage, detailFile: row.items[1].support.filename,
    })),
    { keyword: ' Beacon bay ', grant: true, tool: follow, calls: [[follow, {}], [follow, {}]],
      queries: ['Beacon bay', 'BX-71R2'], status: 'ok', slots: 2, detail: '240 records' },
    { keyword: ' ＢＥＡＣＯＮ   bay ', grant: true, tool: follow, calls: [[follow, {}]],
      queries: ['ＢＥＡＣＯＮ   bay', 'BX-71R2'], status: 'ok', slots: 2, detail: '240 records' },
    { keyword: '旋翼设备', grant: true, tool: follow, calls: [[follow, {}]],
      queries: ['旋翼设备', 'CA-44Q'], status: 'ok', slots: 2, detail: '64 条' },
    { keyword: 'Ledger bay', grant: true, tool: follow, calls: [[follow, {}]],
      queries: ['Ledger bay'], status: 'reference_ambiguous', slots: 1 },
    { keyword: 'Beacon zeppelin', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Beacon zeppelin'],
      status: 'reference_not_found', reason: 'directory_keyword_not_in_passage', slots: 1 },
    { keyword: 'Zephyr landing', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Zephyr landing'],
      status: 'reference_not_found', reason: 'directory_keyword_not_in_passage', slots: 1 },
    { keyword: 'Horizon carrier', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Horizon carrier'],
      status: 'reference_not_found', reason: 'directory_keyword_not_in_passage', slots: 1 },
    { keyword: 'Saffron ledger', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Saffron ledger', 'VF-31G'],
      status: 'reference_source_changed', reason: 'source_version_changed', slots: 2 },
    { keyword: 'Saffron ledger', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Saffron ledger', 'NM-42K'],
      status: 'ok', slots: 2, detail: '84 records', detailFile: 'saffron-current.txt' },
    { keyword: 'Marble shelf', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Marble shelf', 'TH-82F'],
      status: 'reference_source_changed', reason: 'source_version_changed', slots: 2 },
    { keyword: 'Granite pump', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Granite pump'],
      status: 'reference_not_found', slots: 1 },
    { keyword: 'Silver dock', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Silver dock', 'FN-84D'],
      status: 'ok', slots: 2, detail: '32 records' },
    { keyword: 'Larch router', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Larch router', 'WY-25H'],
      status: 'reference_source_changed', reason: 'source_version_changed', slots: 2 },
    { keyword: 'Elm deck', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Elm deck'],
      status: 'reference_not_found', reason: 'directory_keyword_not_in_passage', slots: 1 },
    { keyword: 'Elm deckyard', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Elm deckyard', 'SQ-70P'],
      status: 'ok', slots: 2, detail: '19 records' },
    { keyword: 'Oak relay', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Oak relay', 'OC-67D'],
      status: 'ok', slots: 2, detail: '39 条' },
    { keyword: 'Juniper depot', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Juniper depot', 'FT-63K'],
      status: 'reference_source_check_failed', rejectSource: true, slots: 2 },
    { keyword: 'Juniper depot', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Juniper depot', 'FT-63K'],
      status: 'ok', slots: 2, detail: '50 records' },
    { keyword: 'Ivory counter', grant: true, tool: follow, calls: [[follow, {}]], queries: ['Ivory counter', 'AP-14T'],
      status: 'scope_denied', revokeReceipt: true },
    { keyword: 'Beacon bay', grant: true, tool: follow, calls: [[follow, { query: 'Ledger bay' }]], queries: [] },
    { keyword: 'Beacon bay', grant: false, wrongSessionGrant: true, rejected: [follow, workspaceProbe],
      calls: [[follow, {}], [workspaceProbe, {}]], queries: [] },
    { keyword: ' ', grant: true, queries: [] },
    { grant: true, tool: search, calls: [[search, { query: 'Beacon bay' }]], queries: ['Beacon bay'], status: 'ok' },
    { inlineKeyword: 'Beacon bay', grant: true, tool: search, queries: [] },
    { grant: false, plain: true, keyword: 'Beacon bay', queries: [] },
    { keyword: 'Beacon bay', grant: true, tool: follow, rejected: outOfScope,
      calls: [[follow, {}], ...outOfScope.map(name => [name, {}])],
      queries: ['Beacon bay', 'BX-71R2'], status: 'ok', slots: 2, detail: '240 records' },
    { plain: true, calls: [[localProbe, {}], [workspaceProbe, {}]], queries: [] },
    { usePtc: true, keyword: 'Beacon bay', grant: true, tool: follow, rejected: ['run_code'],
      calls: [[follow, {}], ['run_code', {}]], queries: ['Beacon bay', 'BX-71R2'], status: 'ok', slots: 2, detail: '240 records' },
    { usePtc: true, plain: true, queries: [] },
    { additionOnly: true, keyword: 'Beacon bay', grant: true, tool: follow, calls: [[follow, {}]],
      queries: ['Beacon bay', 'BX-71R2'], status: 'ok', slots: 2, detail: '240 records' },
    { additionOnly: true, plain: true, calls: [[workspaceProbe, {}]], queries: [] },
  ]) {
    scenario = row
    receiptRevoked = false
    steps.length = searches.length = 0
    approvals.length = completed.length = executed.length = activated.length = 0
    const agent = row.additionOnly ? addition.agent : row.usePtc ? ptc.agent : handle.agent
    const rpcId = row.plain ? randomUUID() : knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    if (row.grant || row.wrongSessionGrant) {
      const receiptSession = row.wrongSessionGrant ? ptcId : agent.session.id
      const receipt = await api('/knowledge/sessions/' + receiptSession + '/prompts/' + rpcId, 'PUT')
      assert.equal(receipt.session_id, receiptSession)
      assert.equal(receipt.request_id, rpcId)
    }
    const question = row.inlineKeyword ? 'What is the transfer limit?\n' + knowledgeReferenceLabel + row.inlineKeyword
      : row.question ?? 'What is the transfer limit?'
    const content = [{ type: 'text', text: question }]
    if (row.keyword !== undefined) content.push({ type: 'text', text: knowledgeReferenceLabel + row.keyword })
    agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content }))
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed',
      JSON.stringify(row) + '\n' + errors.map(error => error.stack ?? String(error)).join('\n'))
    if (row.plain) {
      // This adapter intentionally retains historical declarations on ordinary turns.
      assert.ok(steps.every(step => step.toolHistory?.tools.length > 0))
      assert.ok(steps.every(step => row.usePtc ? step.tools.includes('run_code')
        : step.tools.includes(workspaceProbe) && (row.additionOnly || step.tools.includes(localProbe))))
      if (row.calls) assert.deepEqual(executed, row.calls.map(([name]) => name))
    } else {
      assert.deepEqual(steps[0].names, row.tool ? [row.tool] : [])
      assert.ok(steps.every(step => step.tools.every(name => name === row.tool)))
      assert.ok(steps.every(step => step.toolHistory === undefined && (row.additionOnly || step.preservedConversation)))
      assert.deepEqual(activated, [], 'Unrelated conditions should not run on a Knowledge step.')
      assert.deepEqual(executed, [])
    }
    if (row.rejected) for (const name of row.rejected) {
      assert.ok(!approvals.includes(name), `${name} must never reach pre-execution policy`)
      assert.match(completed.find(result => result.name === name && result.denied)?.text ?? '', /only allows the document search tool/)
    }
    if (row.grant) {
      assert.equal(steps[0].hint, row.tool === follow)
      assert.ok(steps.every(step => step.evidenceScope), 'Evidence guidance must survive the last tool call.')
    }
    if (row.plain) assert.ok(steps.every(step => !step.evidenceScope))
    assert.deepEqual(steps[0].content, content)
    assert.deepEqual(searches, row.queries, row.keyword)
    const results = steps.at(-1).results
    if (row.status) assert.ok(results.some(result => result.status === row.status),
      `${row.keyword}: expected ${row.status}, got ${results.map(result => result.status).join(', ')}`)
    if (row.revokeReceipt) assert.deepEqual(results, [{ status: 'scope_denied' }])
    if (row.slots) {
      const result = results.find(result => result.status === row.status)
      assert.equal(result.search_slots_used, row.slots)
      if (row.reason) {
        assert.deepEqual(result.data, { reason: row.reason })
        assert.match(result.notice, row.reason === 'source_version_changed' ? /start a new lookup/ : /entry name as written/)
      }
      if (row.rejectSource) {
        assert.equal(result.data, undefined)
        assert.match(result.notice, /could not be verified/)
      }
      assert.deepEqual(steps.at(-1).names, [])
      assert.equal(steps.at(-1).hint, false)
      if (row.status === 'ok') {
        assert.equal(result.data.identifier, row.queries[1])
        const detail = result.data.reference_matches.find(hit => hit.text.includes(row.detail)
          && (row.detailFile === undefined || row.detailFile === hit.filename))
        assert.ok(detail?.citation_id, `${row.keyword}: expected a citation for the direct evidence`)
        if (row.calls.filter(([name]) => name === follow).length > 1) {
          assert.ok(results.some(value => value.status === 'reference_already_requested'))
        }
      }
    }
  }
  assert.deepEqual(errors, [])
})

test('Knowledge skips language scans that cannot change the reply and keeps hints after a concurrent refund', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  const sid = randomUUID(), scope = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  const prompt = '/knowledge/sessions/' + sid + '/prompts/' + scope
  await api('/session-library-bindings/' + sid, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(prompt, 'PUT')
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  let request = {}
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope, undefined, () => request)
  const gates = new Map(['refund', 'remaining'].map(name => [name, {
    reached: Promise.withResolvers(), resume: Promise.withResolvers(),
  }]))
  t.after(() => { for (const gate of gates.values()) gate.resume.resolve(); client.stop() })
  const sent = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname !== prompt + '/search') return original(url, options)
    const query = target.searchParams.get('q'), hint = target.searchParams.get('language_hints') === 'true'
    sent.push([query, hint])
    const gate = gates.get(query)
    if (gate) { gate.reached.resolve(); await gate.resume.promise }
    if (query === 'refund') return new Response(null, { status: 422 })
    return Response.json({ matches: [], retrieval: { mode: 'empty' }, ...(hint && { language_hints: ['zh'] }) })
  })
  const lookup = (query, translated = false) => client.knowledge(agent, f.signal, query, translated)
  assert.deepEqual((await lookup('first')).data.cross_language, { available: 'zh' })
  assert.equal((await lookup('last')).data.cross_language, undefined)

  request = {}
  assert.deepEqual((await lookup('translate')).data.cross_language, { available: 'zh' })
  assert.deepEqual((await lookup('术语', true)).data.cross_language, { performed: 'zh' })

  request = {}
  const rejected = lookup('refund')
  await gates.get('refund').reached.promise
  const pending = lookup('remaining')
  await gates.get('remaining').reached.promise
  gates.get('refund').resume.resolve()
  assert.equal((await rejected).status, 'invalid_arguments')
  gates.get('remaining').resume.resolve()
  assert.deepEqual((await pending).data.cross_language, { available: 'zh' })
  assert.deepEqual(sent, [['first', true], ['last', false], ['translate', true], ['术语', false],
    ['refund', true], ['remaining', true]])
})

test('Knowledge budget charges retrieval failures and protects in-flight request identity', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const sid = randomUUID(), scope = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  const binding = `/session-library-bindings/${sid}`, prompt = `/knowledge/sessions/${sid}/prompts/${scope}`
  await api(binding, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(prompt, 'PUT')
  const document = await fetch(origin + '/knowledge/documents?filename=late-permission-probe.txt', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'late-permission-probe has a source.',
  })
  assert.equal(document.status, 201, await document.text())
  const agent = { session: { id: sid, header: { cwd: f.directory } } }
  let request = {}, grantRemoved = false, bindingGate, searchGate, authorizedSource = false
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope, undefined, () => request)
  t.after(() => { bindingGate?.resume.resolve(); searchGate?.resume.resolve(); client.stop() })
  const sent = [], original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname === binding && bindingGate) {
      const gate = bindingGate
      bindingGate = undefined
      gate.reached.resolve()
      await gate.resume.promise
    }
    if (target.pathname === prompt && grantRemoved) return new Response(null, { status: 404 })
    if (target.pathname !== prompt + '/search') return original(url, options)

    const query = target.searchParams.get('q')
    sent.push(query)
    if (query === 'denied') return new Response(null, { status: 404 })
    if (query === 'unavailable') return new Response(null, { status: 503 })
    if (query === 'vector-mode-probe') {
      assert.equal(target.searchParams.get('mode'), 'vector')
      assert.equal(target.searchParams.has('fallback'), false)
      target.searchParams.delete('mode')
      target.searchParams.set('q', 'late-permission-probe')
      const payload = await (await original(target, options)).json()
      return Response.json({ ...payload, retrieval: { mode: 'vector' } })
    }
    if (query === 'late-permission-probe') {
      const result = await original(url, options)
      authorizedSource = (await result.clone().json()).matches.length > 0
      grantRemoved = true
      return result
    }
    if (searchGate && query.startsWith('race')) {
      searchGate.started++
      if (searchGate.started === 2) searchGate.reached.resolve()
      await searchGate.resume.promise
    }
    return original(url, options)
  })
  const lookup = (query, translated = false) => client.knowledge(agent, f.signal, query, translated)
  assert.equal(await client.knowledge(agent, f.signal), true)
  assert.equal((await lookup(' ')).status, 'invalid_arguments')
  assert.equal((await lookup('检索', true)).status, 'invalid_arguments')
  assert.deepEqual(sent, [])
  const invalid = 'If any goroutine calls Lock while the lock is already held by one or more readers'
  assert.equal((await lookup(invalid)).status, 'invalid_arguments')
  assert.equal((await lookup('denied')).status, 'not_found')
  assert.equal((await lookup('missing-budget-token')).status, 'empty')
  assert.equal((await lookup('unavailable')).status, 'unavailable')
  assert.equal((await lookup('blocked')).status, 'search_limit_reached')
  assert.equal(await client.knowledge(agent, f.signal), false)
  assert.deepEqual(sent, [invalid, 'denied', 'missing-budget-token', 'unavailable'])

  request = {}
  const waitForBinding = bindingGate = { reached: Promise.withResolvers(), resume: Promise.withResolvers() }
  try {
    const stale = lookup('old-request')
    await waitForBinding.reached.promise
    request = {} // Same session and RPC ID, different claimed request.
    waitForBinding.resume.resolve()
    assert.equal((await stale).status, 'scope_denied')
    assert.equal(sent.includes('old-request'), false)
  } finally { waitForBinding.resume.resolve() }
  const result = await lookup('late-permission-probe')
  assert.equal(authorizedSource, true)
  assert.equal(result.status, 'not_found')
  assert.equal(result.data, null)
  grantRemoved = false
  assert.equal((await lookup('missing-after-grant')).status, 'empty')
  assert.equal(client.knowledgeBudgetExhausted(agent), true)

  request = {}
  searchGate = { started: 0, reached: Promise.withResolvers(), resume: Promise.withResolvers() }
  const parallel = Promise.all([lookup('race-one'), lookup('race-two')])
  try {
    await searchGate.reached.promise
    assert.equal((await lookup('race-three')).status, 'search_limit_reached')
    assert.equal(sent.includes('race-three'), false)
  } finally { searchGate.resume.resolve() }
  assert.deepEqual((await parallel).map(result => result.status), ['empty', 'empty'])

  request = {}
  assert.equal((await lookup('first-keyword')).status, 'empty')
  const vector = await client.knowledge(agent, f.signal, 'vector-mode-probe', false, 'vector')
  assert.equal(vector.status, 'ok')
  assert.equal(vector.data.retrieval.mode, 'vector')
  assert.equal(vector.data.matches[0].filename, 'late-permission-probe.txt')
  assert.equal((await lookup('third-keyword')).status, 'search_limit_reached')
  assert.equal(sent.includes('third-keyword'), false)
})

test('explicit prompt scope overrides search and read without falling back on missing or mixed selection', async t => {
  const f = await fixture(t, 'Default source'), g = await fixture(t, 'Explicit source')
  const sessionId = randomUUID()
  const prompt = () => promptLibraryPrefix + randomUUID().slice(promptLibraryPrefix.length)
  const selected = prompt()
  const base = '/session-library-bindings/' + sessionId
  await api(base, 'PUT', { library_id: f.owner.id, workspace_root: f.directory })
  await api(base + '/prompts/' + selected, 'PUT', { library_id: g.owner.id })
  const agent = { session: { id: sessionId, header: { cwd: f.directory } } }
  let scope = selected
  const client = new SessionMemoryClient(() => origin, () => f.directory, () => scope)
  t.after(() => client.stop())
  const search = () => client.call('search', { query: 'CACHE_TENANT_MISSING' }, agent, f.signal)
  const read = event_id => client.call('read', { event_id, mode: 'source' }, agent, f.signal)
  assert.equal(await client.available(agent, f.signal), true)
  assert.deepEqual((await search()).data.events.map(event => event.event_id), [g.eventId])
  assert.equal((await read(g.eventId)).data.text, 'Explicit source')
  assert.equal((await read(f.eventId)).status, 'not_found')
  for (const denied of [null, prompt()]) {
    scope = denied
    assert.equal(await client.available(agent, f.signal), false)
    assert.equal((await search()).data, null)
  }
  scope = undefined
  assert.deepEqual((await search()).data.events.map(event => event.event_id), [f.eventId])
})

test('original project binding and current directory both restrict activation and execution', async t => {
  const f = await fixture(t)
  assert.equal(await f.client.available(f.agent, f.signal), true)
  const nested = join(f.directory, 'src')
  mkdirSync(nested)
  f.changeCwd(nested)
  assert.equal(await f.client.available(f.agent, f.signal), true)
  f.changeCwd(stateRoot)
  assert.equal(await f.client.available(f.agent, f.signal), false)
  assert.equal((await f.client.search({ query: '缓存' }, f.agent, f.signal)).status, 'scope_denied')
  f.changeCwd(f.directory)
  const outside = { session: { header: { cwd: stateRoot } } }
  assert.equal(await f.client.available(outside, f.signal), false)
  assert.equal((await f.client.read({ event_id: f.eventId }, outside, f.signal)).status, 'scope_denied')
  assert.equal(await f.client.available({ session: { header: { cwd: f.directory, origin: 'subagent' } } }, f.signal), false)
  assert.equal((await f.client.search({ query: '缓存' }, undefined, f.signal)).status, 'scope_denied')
})

test('models cannot override project, lifecycle scope, endpoint or invalid pagination', async t => {
  const f = await fixture(t)
  const requests = []
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => { requests.push({ url: String(url), method: options?.method }); return original(url, options) })
  for (const args of [{ query: 'cache', project_id: randomUUID() }, { query: 'cache', status: 'all' },
    { query: 'cache', url: 'http://example.com' }, { query: ' ' }, { query: 'cache', limit: 4 }, { query: 'cache', offset: -1 }]) {
    assert.equal((await f.client.search(args, f.agent, f.signal)).status, 'invalid_arguments')
  }
  assert.equal(requests.length, 0)
  for (const args of [{ event_id: '../other' }, { event_id: f.eventId, mode: 'source', session_id: '..', end_seq: 6 },
    { event_id: f.eventId, mode: 'source', session_id: 'session-a', end_seq: 6, record_offset: -1 },
    { event_id: f.eventId, query: 'clue', mode: 'summary' },
    { event_id: f.eventId, query: 'clue', session_id: 'session-a' },
    { event_id: f.eventId, mode: 'summary', session_id: 'session-a', end_seq: 6 },
    { event_id: f.eventId, query: 'clue', session_id: 'session-a', end_seq: 6, record_offset: 0 },
    { event_id: f.eventId, query: 'clue', record_offset: 0 }, { event_id: f.eventId, query: 'clue', text_offset: 0 }]) {
    assert.equal((await f.client.read(args, f.agent, f.signal)).status, 'invalid_arguments')
  }
  assert.ok(requests.every(request => request.method === 'GET'))
})

test('cross-project event IDs and source references never return content', async t => {
  const f = await fixture(t), other = await fixture(t, 'PRIVATE_OTHER_PROJECT')
  assert.equal((await f.client.read({ event_id: other.eventId }, f.agent, f.signal)).status, 'not_found')
  assert.equal((await f.client.read({ event_id: other.eventId, query: 'PRIVATE_OTHER_PROJECT' }, f.agent, f.signal)).status, 'not_found')
  const wrong = await f.client.read({ event_id: f.eventId, mode: 'source', session_id: 'other-session', end_seq: 6 }, f.agent, f.signal)
  assert.equal(wrong.status, 'not_found')
  assert.equal((await f.client.read({ event_id: other.eventId, query: 'PRIVATE_OTHER_PROJECT',
    session_id: 'session-a', end_seq: 6 }, f.agent, f.signal)).status, 'not_found')
  assert.ok(!JSON.stringify(wrong).includes('PRIVATE_'))
  assert.equal((await f.client.search({ query: 'PRIVATE_OTHER_PROJECT' }, f.agent, f.signal)).status, 'empty')
})

test('summary-only hits can browse event originals without guessing turn references', async t => {
  const f = await fixture(t)
  const page = await f.client.search({ query: 'Cache debug', channel: 'text' }, f.agent, f.signal)
  assert.equal(page.status, 'ok')
  assert.equal(page.data.events[0].matches.length, 0)
  let args = { event_id: page.data.events[0].event_id, mode: 'source' }
  let content = '', pages = 0
  while (args) {
    const response = await f.client.read(args, f.agent, f.signal)
    assert.ok(['ok', 'empty'].includes(response.status))
    content += response.data.text ?? ''
    args = response.data.next
    assert.ok(++pages < 12)
  }
  assert.match(content, /Original question/)
  assert.match(content, /CACHE_TENANT_MISSING/)
  assert.ok(!content.includes('PRIVATE_'))
})

test('event-scoped search finds the exact turn and uses the local route', async t => {
  const f = await fixture(t, 'SCOPED_ORIGINAL')
  const found = await f.client.search({ event_id: f.eventId, query: 'SCOPED_ORIGINAL' }, f.agent, f.signal)
  assert.equal(found.status, 'ok')
  const hit = found.data.events[0].matches[0]
  const read = await f.client.read({ event_id: f.eventId, mode: 'source', session_id: hit.session_id,
    end_seq: hit.end_seq }, f.agent, f.signal)
  assert.equal(read.data.text, 'SCOPED_ORIGINAL')
  assert.equal(read.data.read_scope.kind, 'turn_source')
  const missing = await f.client.search({ event_id: f.eventId, query: 'Diagnose cache conflict' }, f.agent, f.signal)
  assert.equal(missing.status, 'empty')
  const noTurn = await f.client.read({ event_id: f.eventId, query: 'Diagnose cache conflict' }, f.agent, f.signal)
  assert.equal(noTurn.status, 'empty')
  assert.equal(noTurn.data.reason_code, 'no_matching_turn')
  assert.equal(noTurn.data.at_end_of_range, undefined)
  assert.deepEqual(noTurn.data.matches, [])
})

async function pagesUntilClue(f, request, clue) {
  const pages = []
  while (request) {
    const page = await f.client.read(request, f.agent, f.signal)
    assert.ok(['ok', 'empty'].includes(page.status), JSON.stringify(page))
    pages.push(page)
    if (page.data.text?.includes(clue)) return pages
    request = page.data.next
    assert.ok(pages.length < 20)
  }
  assert.fail('Clue was not visible on any page')
}

test('an exact clue in a later record is delivered on the first source page', async t => {
  const f = await fixture(t, 'Earlier notes. '.repeat(680))
  const clue = 'CACHE_TENANT_MISSING'
  const located = await pagesUntilClue(f, { event_id: f.eventId, query: clue }, clue)
  const sequential = await pagesUntilClue(f, { event_id: f.eventId, mode: 'source',
    session_id: 'session-a', end_seq: f.endSeq }, clue)
  t.diagnostic(`First clue: ${located.length} clue-read page(s), ${sequential.length} sequential pages`)
  assert.equal(located.length, 1)
  assert.ok(sequential.length > 1)
  assert.equal(located[0].data.event_seq, 5)
  assert.equal(located[0].data.source_start, 'clue_match')
  assert.equal(located[0].data.role, 'tool-result')
  assert.equal(located[0].data.text, 'CACHE_TENANT_MISSING: key lacks tenant_id')
  assert.equal(located[0].data.request.record_offset, 5)
  assert.equal(located[0].data.next, null, 'The turn ends with only a hidden control record')
  assert.equal(located[0].data.at_end_of_range, true)
  assert.match(located[0].data.boundary_note, /does not prove earlier pages were read/)
})

test('a clue after a long Unicode prefix starts near its original code-point offset and can continue', async t => {
  const clue = 'UNICODE_TAIL_FIX_71'
  const body = '开头😀\n'.repeat(1900) + clue + '尾部😀\n'.repeat(1000)
  const f = await fixture(t, body)
  const located = await pagesUntilClue(f, { event_id: f.eventId, query: clue }, clue)
  const sequential = await pagesUntilClue(f, { event_id: f.eventId, mode: 'source',
    session_id: 'session-a', end_seq: f.endSeq }, clue)
  t.diagnostic(`First clue: ${located.length} clue-read page(s), ${sequential.length} sequential pages`)
  assert.equal(located.length, 1)
  assert.ok(sequential.length > 1)
  const page = located[0]
  assert.equal(page.data.source_start, 'clue_match')
  assert.equal(page.data.event_seq, 1)
  assert.ok(page.data.text_offset > 3000)
  assert.equal(page.data.request.text_offset, page.data.text_offset)
  const points = Array.from(body)
  assert.equal(page.data.text, points.slice(page.data.text_offset, page.data.next.text_offset).join(''))
  assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_OUTPUT_BYTES)
  const { mode: _omittedMode, ...cursor } = page.data.next
  const continued = await f.client.read(cursor, f.agent, f.signal)
  assert.equal(continued.status, 'ok')
  assert.equal(continued.data.text_offset, page.data.next.text_offset)
  assert.equal(continued.data.text, points.slice(continued.data.text_offset).join(''))
})

test('a literal clue and an explicit turn select the original without an event search', async t => {
  const f = await fixture(t, 'Earlier notes. '.repeat(680))
  const turn = { event_id: f.eventId, session_id: 'session-a', end_seq: f.endSeq }
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.ok(!new URL(url).pathname.endsWith('/search'))
    return original(url, options)
  })
  const found = await f.client.read({ ...turn, query: 'CACHE_TENANT_MISSING' }, f.agent, f.signal)
  assert.equal(found.status, 'ok')
  assert.equal(found.data.source_start, 'clue_match')
  assert.equal(found.data.event_seq, 5)
  assert.match(found.data.text, /CACHE_TENANT_MISSING/)
  for (const query of ['缓存串租户', 'PRIVATE_REASONING']) {
    const missing = await f.client.read({ ...turn, query }, f.agent, f.signal)
    assert.equal(missing.status, 'empty')
    assert.equal(missing.data.reason_code, 'no_matching_source_in_turn')
    assert.equal(missing.data.at_end_of_range, undefined)
    assert.equal(missing.data.text, undefined)
    assert.equal((await f.client.read(missing.data.request, f.agent, f.signal)).data.event_seq, 1)
  }
})

test('reranked lookup is opt-in and its failure leaves explicit literal lookup available', async t => {
  const f = await fixture(t)
  const rankedClient = new MemoryClient(f.owner.id, origin, () => f.directory, true)
  t.after(() => rankedClient.stop())
  const literal = await api(`${f.base}/search?q=${encodeURIComponent('缓存串租户')}`)
  const candidate = { ...literal.events[0], rerank_score: 0.91 }
  const original = globalThis.fetch
  let rankedCalls = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const target = new URL(url)
    if (!target.pathname.endsWith('/search/reranked')) return original(url, options)
    rankedCalls++
    assert.deepEqual(Object.fromEntries(target.searchParams), { q: '缓存相关的历史', limit: '3' })
    return rankedCalls === 1 ? Promise.resolve(Response.json({ project_id: f.owner.id, total: 1, events: [candidate] }))
      : Promise.resolve(Response.json({ detail: 'PROVIDER_SENTINEL' }, { status: 503 }))
  })
  const query = { mode: 'reranked', query: '缓存相关的历史' }
  assert.equal((await f.client.search(query, f.agent, f.signal)).status, 'invalid_arguments')
  assert.equal((await rankedClient.search({ ...query, event_id: f.eventId }, f.agent, f.signal)).status, 'invalid_arguments')
  const ranked = await rankedClient.search(query, f.agent, f.signal)
  assert.equal(ranked.data.events[0].rerank_score, 0.91)
  assert.equal(ranked.data.next_offset, null)
  const offline = await rankedClient.search(query, f.agent, f.signal)
  assert.equal(offline.status, 'unavailable')
  assert.equal(offline.data, null)
  assert.equal(rankedCalls, 2)
  assert.equal((await rankedClient.search({ query: '缓存串租户' }, f.agent, f.signal)).status, 'ok')
})

test('a selected turn ending does not imply other turns in the same event were read', async t => {
  const f = await fixture(t, 'First turn', summary, { sealed: false })
  const stream = await api(f.base + '/streams/session-a')
  const owner = await api(f.base)
  const events = [
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'SECOND_TURN_EVIDENCE' }] } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ].map((event, index) => ({ ...event, seq: 7 + index, time: 1700000000007 + index }))
  const continued = await api(f.base + '/streams/session-a/turns', 'POST', {
    project_revision: owner.updated_at, expected_previous_end_seq: 6,
    expected_current_event_id: f.eventId, expected_event_updated_at: stream.current_event.updated_at,
    source_header: { id: 'session-a', version: 4, cwd: f.owner.root_path }, events,
    analysis: { action: 'continue', reason: 'same debug', title: 'Cache debug', event_type: 'debug', summary,
      retrieval: { keywords: ['CACHE_TENANT_MISSING'], aliases: [] } },
  })
  assert.equal(continued.event_id, f.eventId)
  await api(f.base + '/streams/session-a/close', 'POST', { expected_current_event_id: f.eventId })
  const tail = await f.client.read({ event_id: f.eventId, mode: 'source', session_id: 'session-a',
    end_seq: 6, record_offset: 6 }, f.agent, f.signal)
  assert.equal(tail.status, 'empty')
  assert.equal(tail.data.reason_code, 'end_of_requested_scope')
  assert.equal(tail.data.at_end_of_range, true)
  assert.equal(tail.data.next, null)
  assert.equal(tail.data.read_scope.kind, 'turn_source')
  assert.equal(tail.data.read_scope.start_seq, 0)
  assert.equal(tail.data.read_scope.end_seq, 6)
  assert.match(tail.data.read_scope.note, /other turns.*outside/)
  assert.deepEqual(tail.data.last_record_scanned, { record_offset: 6, session_id: 'session-a',
    event_seq: 6, event_kind: 'turn/end' })
  assert.match(tail.data.position_note, /None is a dialogue turn number/)
  assert.match(tail.data.boundary_note, /does not prove earlier pages were read/)
  assert.equal(Object.hasOwn(tail.data, 'event_complete'), false)
  const second = await f.client.read({ event_id: f.eventId, session_id: 'session-a',
    end_seq: 9, record_offset: 1 }, f.agent, f.signal)
  assert.equal(second.data.text, 'SECOND_TURN_EVIDENCE')
  assert.equal(second.data.event_seq, 8)
  assert.equal(second.data.request.record_offset, 1)
  assert.equal(second.data.read_scope.start_seq, 7)
  assert.equal(second.data.at_end_of_range, true)
  assert.equal(second.data.next, null)
  const located = await f.client.read({ event_id: f.eventId, query: 'SECOND_TURN_EVIDENCE', mode: 'source' }, f.agent, f.signal)
  assert.equal(located.status, 'ok')
  assert.equal(located.data.text, 'SECOND_TURN_EVIDENCE')
  const ambiguous = await f.client.read({ event_id: f.eventId, query: 'CACHE_TENANT_MISSING' }, f.agent, f.signal)
  assert.equal(ambiguous.status, 'ambiguous')
  assert.equal(ambiguous.data.reason_code, 'multiple_matching_turns')
  assert.equal(ambiguous.data.matched_turn_count, 2)
  assert.equal(ambiguous.data.text, undefined)
  const choice = ambiguous.data.matches.find(match => match.end_seq === 9)
  assert.equal((await f.client.read(choice.request, f.agent, f.signal)).data.text, 'SECOND_TURN_EVIDENCE')
  const restricted = await f.client.read({ event_id: f.eventId, session_id: 'session-a', end_seq: 6,
    query: 'SECOND_TURN_EVIDENCE' }, f.agent, f.signal)
  assert.equal(restricted.status, 'empty')
  assert.equal(restricted.data.reason_code, 'no_matching_source_in_turn')
  assert.equal(restricted.data.read_scope.end_seq, 6)
  assert.equal(restricted.data.text, undefined)
})

test('an empty scan page with hidden records continues rather than claiming the range ended', async t => {
  const f = await fixture(t, 'VISIBLE_AFTER_HIDDEN', summary, { prefixHidden: 8 })
  const page = await f.client.read({ event_id: f.eventId, mode: 'source', session_id: 'session-a',
    end_seq: f.endSeq }, f.agent, f.signal)
  assert.equal(page.status, 'empty')
  assert.equal(page.data.reason_code, 'no_visible_text_in_scan_page')
  assert.equal(page.data.at_end_of_range, false)
  assert.equal(page.data.next.record_offset, 8)
  assert.equal(page.data.last_record_scanned.event_seq, 7)
  assert.ok(!JSON.stringify(page).includes('PRIVATE_'))
  const next = await f.client.read(page.data.next, f.agent, f.signal)
  assert.equal(next.status, 'ok')
  assert.equal(next.data.text, 'VISIBLE_AFTER_HIDDEN')
  assert.equal(next.data.event_seq, 9)
  assert.equal(next.data.read_scope.end_seq, f.endSeq)
  assert.equal(next.data.next.record_offset, 11, 'Skip the hidden record before the next visible source')
  const assistant = await f.client.read(next.data.next, f.agent, f.signal)
  assert.equal(assistant.data.text, 'Visible suggestion')
})

test('summary end is scoped to the summary, without claiming the event sources were read', async t => {
  const f = await fixture(t)
  const page = await f.client.read({ event_id: f.eventId }, f.agent, f.signal)
  assert.deepEqual(JSON.parse(page.data.text), summary)
  assert.deepEqual(page.data.read_scope, { kind: 'event_summary' })
  assert.equal(page.data.at_end_of_range, true)
  assert.equal(page.data.next, null)
  assert.match(page.data.boundary_note, /does not prove earlier pages were read or the task completed/)
  const legacy = await f.client.read({ event_id: f.eventId, text_offset: 1 }, f.agent, f.signal)
  assert.equal(legacy.data.text, page.data.text.slice(1))
  const source = await f.client.read({ event_id: f.eventId, mode: 'source' }, f.agent, f.signal)
  assert.equal(source.data.read_scope.kind, 'event_source')
  assert.equal(source.data.text, 'Original question')
})

test('event source EOF describes only the requested listing cursor and has no fabricated last record', async t => {
  const f = await fixture(t)
  const page = await f.client.read({ event_id: f.eventId, record_offset: 7 }, f.agent, f.signal)
  assert.equal(page.status, 'empty')
  assert.deepEqual(page.data.read_scope, { kind: 'event_source' })
  assert.equal(page.data.reason_code, 'end_of_requested_scope')
  assert.equal(page.data.at_end_of_range, true)
  assert.equal(page.data.next, null)
  assert.equal(page.data.last_record_scanned, null)
  assert.match(page.data.boundary_note, /from this cursor/)
})

test('recording disabled still permits read-only history; released/open/deleted are not readable', async t => {
  const f = await fixture(t)
  await api(f.base, 'PATCH', { capture_enabled: false })
  assert.equal(await f.client.available(f.agent, f.signal), true)
  assert.equal((await f.client.read({ event_id: f.eventId }, f.agent, f.signal)).status, 'ok')
  await api(f.base + '/events/' + f.eventId + '/release', 'POST')
  assert.equal((await f.client.search({ query: '缓存' }, f.agent, f.signal)).status, 'empty')
  assert.equal((await f.client.read({ event_id: f.eventId }, f.agent, f.signal)).status, 'not_active')
  await api(f.base + '/events/' + f.eventId, 'DELETE')
  assert.equal((await f.client.read({ event_id: f.eventId }, f.agent, f.signal)).status, 'not_found')
  await api(f.base, 'PATCH', { capture_enabled: true })
  const open = await api(f.base + '/events', 'POST', { title: 'Unfinished', event_type: 'debug' })
  assert.equal((await f.client.read({ event_id: open.id }, f.agent, f.signal)).status, 'not_active')
})

test('release during search, clue lookup, positioning, source read, lookahead or batching discards content', async t => {
  for (const mode of ['search', 'query', 'anchor', 'source', 'lookahead', 'batch']) {
    const f = await fixture(t, 'PRIVATE_OLD_SOURCE')
    const original = globalThis.fetch
    let changed = false
    const mocked = t.mock.method(globalThis, 'fetch', async (url, options) => {
      const response = await original(url, options)
      const target = new URL(url)
      const boundary = ['source', 'lookahead', 'batch'].includes(mode)
        ? target.pathname.endsWith('/records') && target.searchParams.get('offset') === (mode === 'source' ? '1' : '2')
        : mode === 'anchor' ? target.pathname.endsWith('/turns/session-a/6') && target.searchParams.has('q')
          : target.pathname.endsWith('/search')
      if (!changed && boundary) {
        changed = true
        await original(origin + f.base + '/events/' + f.eventId + '/release', { method: 'POST' })
      }
      return response
    })
    const readArgs = mode === 'batch' ? { event_id: f.eventId, mode: 'source' }
      : mode === 'query' || mode === 'anchor' ? { event_id: f.eventId, query: 'PRIVATE_OLD_SOURCE' }
      : { event_id: f.eventId, mode: 'source', session_id: 'session-a', end_seq: 6 }
    const response = mode === 'search' ? await f.client.search({ query: '缓存' }, f.agent, f.signal)
      : await f.client.read(readArgs, f.agent, f.signal, mode === 'batch')
    assert.equal(changed, true)
    assert.equal(response.status, 'not_active')
    assert.equal(response.data, null)
    mocked.mock.restore()
  }
})

test('working-directory change during a read discards the result', async t => {
  const f = await fixture(t)
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await original(url, options)
    if (String(url).includes('/search?')) f.changeCwd(stateRoot)
    return response
  })
  assert.equal((await f.client.search({ query: '缓存' }, f.agent, f.signal)).status, 'scope_denied')
})

test('Unicode/control-character source pages are byte-bounded and reconstruct exactly', async t => {
  const originalText = '原文😀\n\u0000"\\'.repeat(900)
  const f = await fixture(t, originalText)
  for (const scope of [{ session_id: 'session-a', end_seq: 6 }, {}]) {
    let args = { event_id: f.eventId, mode: 'source', ...scope, record_offset: 1 }
    let reconstructed = '', pages = 0
    while (args?.record_offset === 1) {
      const response = await f.client.read(args, f.agent, f.signal, true)
      assert.equal(response.status, 'ok')
      assert.equal(response.data.format, 'visible_source')
      assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= MAX_OUTPUT_BYTES)
      assert.equal(response.data.text_offset, Array.from(reconstructed).length)
      reconstructed += response.data.text
      args = response.data.next
      assert.ok(++pages < 20)
    }
    assert.equal(reconstructed, originalText)
    assert.ok(pages > 1)
  }
})

test('long summary pages preserve structured roles after exact reconstruction', async t => {
  // Summary labels strip boundary whitespace on ingestion; keep a nonblank sentinel.
  const original = { ...summary, facts: ['中文😀\n'.repeat(2500) + 'END'] }
  const f = await fixture(t, 'Short question', original)
  let args = { event_id: f.eventId }, reconstructed = '', pages = 0
  while (args) {
    const response = await f.client.read(args, f.agent, f.signal)
    assert.equal(response.status, 'ok')
    assert.equal(response.data.format, 'summary_json')
    assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= MAX_OUTPUT_BYTES)
    reconstructed += response.data.text
    args = response.data.next
    assert.ok(++pages < 20)
  }
  assert.deepEqual(JSON.parse(reconstructed), original)
  assert.ok(pages > 1)
})

test('search byte packing preserves result order and a usable continuation offset', async t => {
  const f = await fixture(t)
  const page = await api(f.base + '/search?q=' + encodeURIComponent('缓存'))
  const event = await api(f.base + '/events/' + f.eventId)
  const hit = page.events[0]
  const candidates = Array.from({ length: 3 }, () => ({ ...hit, event_id: randomUUID(), title: '中'.repeat(255),
    summary_preview: '\u0000'.repeat(600), matches: [0, 1].map(() => ({ ...hit.matches[0],
      excerpt: '\u0000'.repeat(240), matched_terms: Array(4).fill('\u0000'.repeat(96)) })) }))
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url)
    if (target.pathname.endsWith('/search')) {
      const offset = Number(target.searchParams.get('offset'))
      return Response.json({ ...page, total: candidates.length, events: candidates.slice(offset, offset + 3) })
    }
    const candidate = candidates.find(hit => target.pathname === f.base + '/events/' + hit.event_id)
    if (candidate) return Response.json({ ...event, id: candidate.event_id, title: candidate.title })
    return original(url, options)
  })
  let offset = 0
  const ids = []
  do {
    const response = await f.client.search({ query: '缓存', offset }, f.agent, f.signal)
    assert.equal(response.status, 'ok')
    assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= MAX_OUTPUT_BYTES)
    ids.push(...response.data.events.map(event => event.event_id))
    offset = response.data.next_offset
  } while (offset !== null)
  assert.deepEqual(ids, candidates.map(event => event.event_id))
})

test('upstream failure, malformed and oversized bodies yield no fabricated memory or diagnostic body', async t => {
  const f = await fixture(t)
  const original = globalThis.fetch
  for (const broken of [() => { throw new Error('PRIVATE_ERROR_BODY') },
    () => new Response('PRIVATE_ERROR_BODY', { status: 503 }),
    () => new Response('PRIVATE_INVALID_JSON', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('x'.repeat(1048577), { headers: { 'Content-Type': 'application/json' } })]) {
    const mocked = t.mock.method(globalThis, 'fetch', async (url, options) => String(url).includes('/search?') ? broken() : original(url, options))
    const response = await f.client.search({ query: 'cache' }, f.agent, f.signal)
    assert.ok(['unavailable', 'response_too_large'].includes(response.status))
    assert.equal(response.data, null)
    assert.ok(!JSON.stringify(response).includes('PRIVATE_'))
    mocked.mock.restore()
  }
})

test('HTTP redirects are rejected before reaching the new destination; offline activation stays unavailable', async t => {
  const f = await fixture(t)
  let escaped = 0, offline = false
  const server = createServer((request, response) => {
    if (request.url === '/escape') escaped++
    if (offline) { response.writeHead(503); response.end('PRIVATE_UPSTREAM'); return }
    if (request.url.includes('/search?')) { response.writeHead(302, { Location: '/escape' }); response.end(); return }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(f.owner))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const client = new MemoryClient(f.owner.id, `http://127.0.0.1:${server.address().port}`, () => f.directory)
  t.after(() => client.stop())
  const response = await client.search({ query: 'cache' }, f.agent, f.signal)
  assert.equal(response.status, 'unavailable')
  assert.equal(escaped, 0)
  offline = true
  assert.equal(await client.available(f.agent, f.signal), false)
})

test('caller cancellation and plugin stop do not return a successful memory', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.client.search({ query: 'cache' }, f.agent, controller.signal), { name: 'AbortError' })
  const original = globalThis.fetch
  const started = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/search?')) {
      started.resolve()
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
    }
    return original(url, options)
  })
  const pending = f.client.search({ query: 'cache' }, f.agent, f.signal)
  await started.promise
  f.client.stop()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('backend configuration only accepts an explicit project and local HTTP origin', () => {
  for (const backend of ['https://example.com', 'http://127.0.0.1/path', 'http://user:pass@localhost', 'http://127.0.0.1/?token=x']) {
    assert.throws(() => new MemoryClient(randomUUID(), backend, () => stateRoot))
  }
  assert.throws(() => new MemoryClient('../projects', 'http://127.0.0.1:8000', () => stateRoot))
})
