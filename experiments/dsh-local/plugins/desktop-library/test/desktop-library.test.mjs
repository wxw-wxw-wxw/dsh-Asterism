import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureDesktopProfile } from '../profile.mjs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { apply } from '../../service-bridge/src/index.ts'
import { apply as eventTools } from '../../memory-tools/src/index.ts'

test('first launch creates one entry and later checks preserve Desktop-owned settings', t => {
  const temp = mkdtempSync(join(tmpdir(), 'asterism-profile-'))
  const file = join(temp, 'cordis.patch.yml')
  t.after(() => { unlinkSync(file); rmdirSync(temp) })
  const ensure = () => ensureDesktopProfile(file, 'D:/local/index.mjs')
  ensure()
  ensure()
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].insert.length, 1)
  const yaml = '- insert:\n  - id: asterism-desktop-library\n    name: D:/local/index.mjs\n- id: ui-chat\n  config: {transcriptView: standard}\n'
  writeFileSync(file, yaml)
  ensure()
  assert.equal(readFileSync(file, 'utf8'), yaml)
  for (const changed of [yaml + yaml, yaml.replace('local', 'other'), yaml.replace('name:', 'disabled: true\n    name:'), '[]']) {
    writeFileSync(file, changed)
    assert.throws(ensure)
    assert.equal(readFileSync(file, 'utf8'), changed)
  }
})

test('Management-only bridge enrolls fresh root sessions without granting Agent access', async t => {
  const paths = new Set()
  const listeners = new Map()
  const libraryId = '35a20b45-82b1-4e84-834b-c97d47f5021d'
  const id = 'session-' + libraryId
  const header = { id, cwd: process.cwd(), createdAt: Date.now() + 1000 }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, body })
    return Response.json({ session_id: id, workspace_root: body.workspace_root,
      library: { id: libraryId, name: 'My Workspace', kind: 'project' } })
  })
  const ctx = {
    effect: run => run(),
    connection: { fetch: { register(route) { paths.add(route.path) } } },
    provide() { assert.fail('No Agent backend on Desktop') },
    inject(_, run) { run(ctx) },
    on(event, run) { listeners.set(event, run) },
    sessions: { get: () => ({ header }) },
    get: () => ({ list: () => [{ title: 'My Workspace', path: header.cwd }] }),
  }
  apply(ctx, { managementOnly: true, sessionLibraries: true, backendUrl: 'http://127.0.0.1:8000' })
  for (const path of ['health', 'prompt-libraries', 'timeline', 'me-items', 'knowledge', 'knowledge-upload']) {
    assert.ok(paths.has('/api/memoryhub/' + path), path)
  }
  for (const path of ['session-libraries', 'session-binding']) assert.ok(paths.has('/api/memoryhub/' + path))
  for (const path of ['me-access', 'prompt-library']) {
    assert.ok(!paths.has('/api/memoryhub/' + path), path)
  }
  const create = listeners.get('session/created')
  for (const extra of [{ origin: 'subagent' }, { parentSession: id }, { createdAt: 1 }, { cwd: undefined }]) {
    create({ header: { ...header, ...extra } })
  }
  create({ header })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.pathname, '/session-library-bindings/' + id)
  assert.equal(calls[0].body.workspace_library_name, 'My Workspace')
})

test('desktop pre-step classifies once without tool activation callbacks or single-message grants', async t => {
  const registered = [], listeners = new Map(), intents = []
  const id = 'session-35a20b45-82b1-4e84-834b-c97d47f5021d'
  const rpcId = '46054c13-f2ee-4e33-a48a-4527bf400400'
  const agent = { session: { id, header: { id, cwd: process.cwd() } } }
  const message = { id: 'first', source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'Hi' }] }
  const modelSelection = { provider: 'test', model: 'fixture' }
  const signal = new AbortController().signal
  const ctx = {
    on(name, listener) { listeners.set(name, listener) },
    tools: { register(tool) { registered.push(tool.name) } },
    workingDirectory: { get: () => process.cwd() },
    memoryhubLibraryBackend: () => 'http://127.0.0.1:41889',
    effect: run => t.after(run()),
    llm: { async prepareCall(config) {
      assert.equal(config.model, modelSelection.model)
      return { config, async *stream() {
        yield { type: 'text-delta', index: 0, text: 'CHAT' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } },
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const root = '/session-library-bindings/' + id
    if (url.pathname === root) return Response.json({ session_id: id, workspace_root: process.cwd(),
      library: { id: '35a20b45-82b1-4e84-834b-c97d47f5021d', kind: 'project' } })
    assert.equal(url.pathname, root + '/intents/' + rpcId)
    if (init.method !== 'PUT') return new Response(null, { status: 404 })
    const { intent } = JSON.parse(init.body)
    intents.push(intent)
    return Response.json({ session_id: id, request_id: rpcId, intent })
  })
  eventTools(ctx, { sessionLibraries: true, desktopEvents: true })
  assert.deepEqual(registered, ['memory_search', 'memory_read', 'memory_me_search', 'memory_me_suggest'])
  listeners.get('agent/inbox/claimed')({ agent, message, turn: 1 })
  const step = messages => listeners.get('agent/pre-step')({ agent, modelSelection, signal, messages },
    async () => [...intents])
  assert.deepEqual(await step([message]), ['chat'])
  assert.deepEqual(await step([]), ['chat'])
  listeners.get('session/event')(agent.session, { type: 'turn/end' })
  assert.deepEqual(await step([message]), ['chat'])
})

test('Desktop uses the Host React overlay without the Web composer', () => {
  const build = fileURLToPath(new URL('../../service-bridge/scripts/build-client.mjs', import.meta.url))
  execFileSync(process.execPath, [build, '--desktop'])
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let definition
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load(value) { definition = value } } } })
  assert.equal(definition.id, 'asterism-desktop-library')
  const plugin = definition.factory(name => {
    assert.equal(name, 'react')
    return {}
  })
  const registered = []
  plugin.apply({ slots: {
    inject(name, callback) { assert.ok(['shell.overlay', 'conversation.input.dock'].includes(name)); callback() },
    register(entry) { registered.push(entry.id) },
  } })
  assert.deepEqual(registered, ['memoryhub-connection-check', 'memoryhub-engineering-timeline', 'memoryhub-session-library'])
  assert.doesNotMatch(code, /function SessionLibraryLauncher/)
})
