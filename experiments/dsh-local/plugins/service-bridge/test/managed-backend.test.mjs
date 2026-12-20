import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { knowledgePromptPrefix, promptLibraryPrefix } from '../../prompt-library-id.mjs'
import { serveKnowledge } from '../src/knowledge.ts'

const runtime = fileURLToPath(new URL('../../../', import.meta.url))
const backend = fileURLToPath(new URL('../../../../../backend/', import.meta.url))
const python = join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

function sandbox() {
  const directory = join(runtime, '.state', 'managed-bridge-test-' + randomUUID())
  mkdirSync(directory, { recursive: true })
  return directory
}

function launch(t, executable, args, cwd, env, marker, input = 'ignore') {
  const child = spawn(executable, args, { cwd, env: { ...process.env, ...env },
    windowsHide: true, stdio: [input, 'pipe', 'pipe'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    return closed
  }
  t.after(stop)
  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Fixture startup timed out')), 30000)
    let output = ''
    const collect = chunk => {
      output = (output + chunk.toString()).slice(-10000)
      const match = output.match(marker)
      if (match) { clearTimeout(deadline); resolve(match[1]) }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(deadline); reject(error) })
    void closed.then(() => {
      clearTimeout(deadline)
      reject(new Error('Fixture stopped before readiness: ' + output.replace(/([?&]token=)\S+/g, '$1[redacted]').slice(-1500)))
    })
  })
  return { child, closed, stop, ready }
}

async function host(t, root, projectId, database, index, sessionLibraries = false) {
  const home = join(root, `host-${index}`)
  mkdirSync(home, { recursive: true })
  const patch = join(home, 'managed.patch.yml')
  const overlay = [{ id: 'memoryhub-service-bridge', config: {
    timelineProjectId: projectId, managedBackend: true, sessionLibraries,
  } }]
  if (sessionLibraries) overlay.push({ insert: [{ id: 'memoryhub-memory-tools',
    name: fileURLToPath(new URL('../../memory-tools/src/index.ts', import.meta.url)),
    inject: ['memoryhubLibraryBackend'], config: { sessionLibraries: true },
  }] })
  writeFileSync(patch, JSON.stringify(overlay))
  const instance = launch(t, process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', fileURLToPath(new URL('../bridge.patch.yml', import.meta.url)), '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open'], root,
  { DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), MEMORYHUB_DATABASE_URL: database },
  sessionLibraries
    ? /^(?=[\s\S]*\[memoryhub-memory-tools\] loaded)[\s\S]*?dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/
    : /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
  const loginUrl = await instance.ready
  const origin = new URL(loginUrl).origin
  const login = await fetch(loginUrl, { redirect: 'manual' })
  assert.equal(login.status, 303)
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  assert.equal((await fetch(origin + '/api/memoryhub/health')).status, 401)
  const api = (path, method = 'GET', body, headers = {}) => fetch(origin + '/api/' + path, {
    method, headers: { Cookie: cookie, Origin: origin, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000),
  })
  const get = (path, method = 'GET') => api('memoryhub/' + path, method)
  assert.equal((await get('timeline', 'HEAD')).status, 204)
  return { get, api, origin, stop: instance.stop }
}

async function health(get) {
  const end = Date.now() + 16000
  while (Date.now() < end) {
    const result = await (await get('health')).json()
    if (result.state !== 'starting') return result
    await wait(150)
  }
  assert.fail('Managed service did not settle')
}

test('DSH reopens the existing timeline and session library bindings after restart', { timeout: 75000 }, async t => {
  const root = sandbox(), database = 'sqlite:///' + join(root, 'existing.db').replaceAll('\\', '/')
  const seed = launch(t, python, ['-m', 'app.managed_server'], backend,
    { MEMORYHUB_DATABASE_URL: database, MEMORYHUB_CHROMA_PATH: '' }, /MEMORYHUB_READY (\d+)/, 'pipe')
  const seedUrl = 'http://127.0.0.1:' + await seed.ready
  const post = async (path, body) => {
    const response = await fetch(seedUrl + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' } })
    assert.equal(response.status, 201, `Failed to seed ${path}`)
    return response.json()
  }
  const owner = await post('/projects', { name: 'Existing Project', root_path: root, capture_enabled: true })
  const event = await post(`/projects/${owner.id}/events`, { title: 'Existing event', event_type: 'debug' })
  seed.child.stdin.end()
  assert.equal(await seed.closed, 0)
  const sessionIds = [randomUUID(), randomUUID()]
  const request = promptLibraryPrefix + randomUUID().slice(promptLibraryPrefix.length)
  const bindings = []
  const bindingPath = id => `memoryhub/session-binding?session_id=${id}`
  for (const index of [1, 2]) {
    const instance = await host(t, root, owner.id, database, 1, true)
    assert.deepEqual(await health(instance.get), { connected: true, state: 'connected' })
    const page = await instance.get('timeline')
    assert.equal(page.status, 200)
    const { project_name, events } = await page.json()
    assert.equal(project_name, 'Existing Project')
    assert.deepEqual(events.map(row => [row.id, row.title]), [[event.id, 'Existing event']])
    assert.equal((await fetch(instance.origin + '/api/' + bindingPath(sessionIds[0]))).status, 401)
    const catalog = await (await instance.get('session-libraries')).json()
    assert.ok(catalog.libraries.every(row => row.kind !== 'chat'))
    const promptCatalog = await (await instance.get('prompt-libraries')).json()
    const chat = promptCatalog.libraries.find(row => row.kind === 'chat')
    assert.ok(chat)
    assert.equal((await instance.api(bindingPath(randomUUID()))).status, 404)
    if (index === 1) {
      // Let DSH mint the ID as it does for a sidebar click. No binding PUT from the test.
      const native = await instance.api('session/create', 'POST', { type: 'client-request', rpcId: randomUUID(),
        method: 'session/create', payload: { args: { request: { cwd: root } } } })
      const id = (await native.json()).result.value.sessionId
      assert.match(id, /^session-/)
      let enrolled
      for (let attempt = 0; attempt < 30; attempt++) {
        enrolled = await (await instance.api(bindingPath(id))).json()
        if (enrolled.library) break
        await wait(100)
      }
      assert.equal(enrolled.session_id, id)
      assert.equal(enrolled.library.id, owner.id)
      bindings.push(enrolled)
      for (const [position, sessionId] of sessionIds.entries()) {
        const created = await instance.api('session/create', 'POST', { type: 'client-request', rpcId: randomUUID(),
          method: 'session/create', payload: { args: { request: { cwd: root, sessionId } } } })
        const { result } = await created.json()
        assert.equal(result.ok, true, JSON.stringify(result))
        assert.equal(result.value.sessionId, sessionId)
        const choice = position ? { library_id: owner.id } : { new_library_name: 'New library' }
        assert.equal((await instance.api(bindingPath(sessionId), 'PUT', { ...choice, workspace_root: root })).status, 400)
        const response = await instance.api(bindingPath(sessionId), 'PUT', choice)
        const binding = await response.json()
        assert.equal(response.status, 200, JSON.stringify(binding))
        assert.equal(binding.library.name, position ? 'Existing Project' : 'New library')
        assert.deepEqual(await (await instance.api(bindingPath(sessionId), 'PUT', choice)).json(), binding)
        bindings.push(binding)
      }
      assert.notEqual(bindings[1].library.id, bindings[2].library.id)
    }
    const route = `memoryhub/prompt-library?session_id=${sessionIds[0]}&request_id=${request}`
    assert.equal((await fetch(instance.origin + '/api/' + route, { method: 'PUT' })).status, 401)
    const selected = await instance.api(route, 'PUT', { library_id: chat.id })
    assert.equal(selected.status, 200)
    assert.deepEqual(await selected.json(), { session_id: sessionIds[0], request_id: request, library: chat })
    assert.equal((await instance.api(route, 'PUT', { library_id: owner.id })).status, 409)
    for (const binding of bindings) assert.deepEqual(await (await instance.api(bindingPath(binding.session_id))).json(), binding)
    await instance.stop()
  }
})

test('SQLite startup failure leaves the native Host and timeline entry reachable', { timeout: 45000 }, async t => {
  const root = sandbox(), database = 'sqlite:///' + join(root, 'missing', 'test.db').replaceAll('\\', '/')
  const instance = await host(t, root, randomUUID(), database, 1)
  const failure = { connected: false, state: 'startup-failed' }
  assert.deepEqual(await health(instance.get), failure)
  const page = await instance.get('timeline')
  assert.equal(page.status, 503)
  assert.deepEqual(await page.json(), failure)
  mkdirSync(join(root, 'missing'))
  assert.deepEqual(await health(instance.get), failure)
  const retry = () => instance.api('memoryhub/health', 'POST', undefined, { 'X-Asterism-Retry': '1' })
  assert.equal((await (await retry()).json()).state, 'starting')
  assert.equal((await (await retry()).json()).state, 'starting')
  assert.deepEqual(await health(instance.get), { connected: true, state: 'connected' })
  assert.equal((await (await retry()).json()).state, 'connected')
})

test('the owned worker exits when its Node parent is terminated', { timeout: 40000 }, async t => {
  const root = sandbox()
  const module = new URL('../src/managed-backend.ts', import.meta.url).href
  const source = `import { startManagedBackend } from ${JSON.stringify(module)};
    const service = startManagedBackend();
    const interval = setInterval(() => { const value = service.current();
      if (value.url) { clearInterval(interval); console.log('WORKER ' + value.url.port) }
    }, 100);`
  const parent = launch(t, process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', source], root,
    { MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(root, 'owned.db').replaceAll('\\', '/') }, /WORKER (\d+)/)
  const url = 'http://127.0.0.1:' + await parent.ready + '/health'
  assert.equal((await fetch(url)).status, 200)
  await parent.stop()
  const end = Date.now() + 6000
  while (Date.now() < end) {
    const available = await fetch(url, { signal: AbortSignal.timeout(500) }).then(() => true, () => false)
    if (!available) return
    await wait(100)
  }
  assert.fail('Worker was still reachable after its owning process exited')
})

test('managed Knowledge and event libraries share the local model on cold start', {
  timeout: 45000, skip: process.env.ASTERISM_TEST_KNOWLEDGE_VECTOR !== '1',
}, async t => {
  const directory = sandbox()
  const database = 'sqlite:///' + join(directory, 'knowledge.db').replaceAll('\\', '/')
  const start = vector => launch(t, python, ['-m', 'app.managed_server'], backend,
    { MEMORYHUB_DATABASE_URL: database, MEMORYHUB_CHROMA_PATH: '', MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH: vector,
      MEMORYHUB_EVENT_VECTOR_SEARCH: vector }, /MEMORYHUB_READY (\d+)/, 'pipe')
  let instance = start('0')
  let origin = new URL('http://127.0.0.1:' + await instance.ready)
  const custom = await archive('Custom scope', true)
  const paraphrase = '如何停用被盗的用户登录信息'
  assert.deepEqual((await eventSearch(custom, paraphrase)).events, [])
  instance.child.stdin.end()
  assert.equal(await instance.closed, 0)

  instance = start('1')
  origin = new URL('http://127.0.0.1:' + await instance.ready)
  assert.equal((await fetch(new URL('/health', origin), { signal: AbortSignal.timeout(4000) })).status, 200)

  const bridge = (params, init) => serveKnowledge(new Request('http://localhost/?' + new URLSearchParams(params), init), origin)
  for (const [filename, release, body] of [['security.txt', '17', 'Revoke all compromised user credentials immediately.'],
    ['shipping.txt', '16', 'Refrigerated trucks transport groceries.']]) {
    const response = await bridge({ filename, source_product: 'postgresql', source_release: release }, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body })
    assert.equal(response.status, 201, await response.clone().text())
  }
  let status
  for (const deadline = Date.now() + 10000; Date.now() < deadline; await wait(150)) {
    status = await (await bridge({ action: 'vector-status' })).json()
    assert.ok(['indexing', 'ready'].includes(status.status), JSON.stringify(status))
    if (status.status === 'ready') break
  }
  assert.deepEqual(status, { status: 'ready', indexed_chunks: 2, current_chunks: 2 })
  const q = 'Disable stolen access credentials'
  assert.deepEqual((await (await bridge({ action: 'search', q })).json()).matches, [])
  const result = await (await bridge({ action: 'vector-search', q })).json()
  assert.equal(result.retrieval.mode, 'vector')
  const [hit] = result.matches
  assert.equal(hit.filename, 'security.txt')
  const source = await (await bridge({ action: 'source', id: hit.document_id, version: hit.version, chunk: hit.chunk })).json()
  assert.deepEqual(source, hit)

  const panel = (action, release, query = q) => bridge({ action, q: query, source_product: 'postgresql', source_release: release })
  assert.equal((await bridge({ action: 'search', q, source_release: '16' })).status, 422)
  assert.deepEqual((await (await panel('search', '17', 'credentials')).json()).matches.map(match => match.filename), ['security.txt'])
  assert.deepEqual((await (await panel('search', '16', 'credentials')).json()).matches, [])
  assert.deepEqual((await (await panel('vector-search', '16')).json()).matches.map(match => match.filename), ['shipping.txt'])
  assert.equal((await (await panel('vector-search', '18')).json()).source_scope.status, 'missing')

  const sessionId = randomUUID(), requestId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
  const prompt = `/knowledge/sessions/${sessionId}/prompts/${requestId}`
  assert.equal((await fetch(new URL(`/session-library-bindings/${sessionId}`, origin), { method: 'PUT',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_root: directory, new_library_name: 'Vector scope' }) })).status, 200)
  assert.equal((await fetch(new URL(prompt, origin), { method: 'PUT' })).status, 200)
  const scoped = release => fetch(new URL(`${prompt}/search?` + new URLSearchParams({ q, mode: 'vector',
    source_product: 'postgresql', source_release: release }), origin))
  const limited = await scoped('16')
  assert.equal(limited.status, 200)
  const filtered = await limited.json()
  assert.deepEqual(filtered.matches.map(match => [match.filename, match.source_release]), [['shipping.txt', '16']])
  assert.equal((await (await scoped('18')).json()).source_scope.status, 'missing')

  async function write(path, method, value) {
    const response = await fetch(new URL(path, origin), { method,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
    assert.ok(response.ok, await response.clone().text())
    return response.json()
  }
  async function archive(name, custom) {
    const id = randomUUID(), path = `/session-library-bindings/${id}`
    const choice = custom ? { library_id: (await write('/libraries', 'POST', { name, kind: 'custom' })).id }
      : { new_library_name: name }
    const { library } = await write(path, 'PUT', { workspace_root: directory, ...choice })
    const receipt = await write(path + '/archive/turns', 'POST', { project_revision: library.updated_at,
      expected_previous_end_seq: -1, expected_current_event_id: null, expected_event_updated_at: null,
      source_header: { id, cwd: directory, version: 4 },
      events: [{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: 'Original archive detail: credential epoch 13.' }] } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
        .map((event, seq) => ({ ...event, seq, time: 1700000000000 + seq })),
      analysis: { action: 'start', reason: 'fixture', title: '撤销泄露的账户凭据', event_type: 'debug',
        summary: { goal: '撤销泄露的账户凭据', facts: ['立即禁用被盗账号的密码和访问凭证'], decisions: [], suggestions: [],
          hypotheses: [], outcome: 'completed', outcome_detail: '已撤销账户密码和访问凭据', next_steps: [] } } })
    const sealed = await write(path + '/archive/close', 'POST', { expected_current_event_id: receipt.event_id })
    return { path, library, event: sealed }
  }
  const unrelated = await archive('Other project scope', false)
  async function eventSearch(scope, query) {
    return (await fetch(new URL(scope.path + '/search?' + new URLSearchParams({ q: query }), origin))).json()
  }
  let recalled, foreignRecall
  for (const deadline = Date.now() + 12000; Date.now() < deadline; await wait(200)) {
    recalled = await eventSearch(custom, paraphrase)
    foreignRecall = await eventSearch(unrelated, paraphrase)
    if (recalled.events?.length && foreignRecall.events?.length) break
  }
  assert.deepEqual(recalled.events.map(hit => [hit.event_id, hit.matched_fields]), [[custom.event.id, ['semantic']]])
  assert.deepEqual(foreignRecall.events.map(hit => hit.event_id), [unrelated.event.id])
  const exact = await eventSearch(custom, 'credential epoch 13')
  assert.equal(exact.events[0].event_id, custom.event.id)
  assert.ok(exact.events[0].matches[0].records_path)
  assert.equal((await fetch(new URL(exact.events[0].matches[0].records_path, origin))).status, 200)
  await write(`/libraries/${custom.library.id}/events/${custom.event.id}/release?` + new URLSearchParams({ expected_updated_at: custom.event.updated_at }), 'POST', {})
  assert.deepEqual((await eventSearch(custom, paraphrase)).events, [])
  instance.child.stdin.end()
  assert.equal(await instance.closed, 0)
})
