import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { isKnowledgePromptId, knowledgePromptPrefix, knowledgeReferenceLabel } from '../../prompt-library-id.mjs'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))

test('native Host authenticates timeline, details, sources, metadata, lifecycle, vector status and delete', async t => {
  const projectId = randomUUID(), eventId = randomUUID(), forwarded = []
  const chatId = randomUUID()
  const eventPath = `/projects/${projectId}/events/${eventId}`
  const version = '2026-11-11T01:02:03.123456Z'
  const editedVersion = '2026-11-11T01:02:04Z'
  const restoredVersion = '2026-11-11T01:02:05Z'
  const changes = { event_type: 'work', tags: ['标签'], retained: false }
  const knowledgeLocation = '/knowledge/sources/by-location?filename=guide.md&start_line=7&end_line=9'
  const detail = { project_id: projectId, id: eventId, title: 'Synthetic Detail', event_type: 'debug',
    status: 'released', phase: 'sealed', retained: true, tags: ['fixture'], updated_at: version,
    working_summary: 'DO_NOT_FORWARD', summary: { goal: 'Review archived sources', facts: [], decisions: [],
      suggestions: [], hypotheses: [], next_steps: [], outcome: 'unverified', outcome_detail: '', private: 'DO_NOT_FORWARD' } }
  const backend = createServer(async (request, response) => {
    forwarded.push(request.url)
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/health') response.end(JSON.stringify({ status: 'ok' }))
    else if (request.url.startsWith(`/libraries/${chatId}/timeline?`)) {
      response.end(JSON.stringify({ project_id: chatId, project_name: 'Chat', events: [], next_offset: null }))
    } else if (request.url.startsWith(`/libraries/${chatId}/events/`)) {
      response.writeHead(404).end('{}')
    } else if (request.url === eventPath) {
      response.end(JSON.stringify(detail))
    } else if (request.method === 'PATCH') {
      const url = new URL(request.url, 'http://localhost')
      assert.equal(url.pathname, eventPath)
      assert.equal(url.searchParams.get('expected_updated_at'), version)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), changes)
      response.end(JSON.stringify({ ...detail, ...changes, updated_at: editedVersion }))
    } else if (request.method === 'POST') {
      const url = new URL(request.url, 'http://localhost')
      assert.equal(url.pathname, eventPath + '/reactivate')
      assert.equal(url.searchParams.get('expected_updated_at'), editedVersion)
      response.end(JSON.stringify({ ...detail, ...changes, status: 'active', updated_at: restoredVersion }))
    } else if (request.method === 'DELETE') {
      const url = new URL(request.url, 'http://localhost')
      assert.equal(url.pathname, eventPath)
      assert.equal(url.searchParams.get('expected_updated_at'), restoredVersion)
      response.writeHead(204).end()
    } else if (request.url === eventPath + '/source-page?record_offset=2&text_offset=0') {
      response.end(JSON.stringify({ project_id: projectId, event_id: eventId, records: [{
        session_id: 'session-1', event_seq: 3, event_type: 'assistant/message', occurred_at: '2026-11-10T01:00:00Z',
        text: 'Original text', text_offset: 0, total_chars: 13, raw_event: { private: 'DO_NOT_FORWARD' },
      }], next: null }))
    } else if (request.url === eventPath + '/vector-index') {
      response.end(JSON.stringify({ project_id: projectId, event_id: eventId, state: 'pending', failure_stage: null }))
    } else if (request.url === knowledgeLocation) {
      response.end(JSON.stringify({ filename: 'guide.md', version: 1, start_line: 7, end_line: 9, text: 'Synthetic document source' }))
    } else {
      assert.equal(request.url, `/projects/${projectId}/timeline?status=active&order=oldest&limit=20&offset=0`)
      response.end(JSON.stringify({ project_id: projectId, project_name: 'Synthetic Timeline', events: [], next_offset: null }))
    }
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => {
    backend.closeAllConnections()
    return new Promise(resolve => backend.close(resolve))
  })

  const stateRoot = join(runtimeRoot, '.state', `bridge-host-${randomUUID()}`)
  mkdirSync(stateRoot, { recursive: true })
  mkdirSync(join(runtimeRoot, 'test-workspace'), { recursive: true })
  const override = join(stateRoot, 'backend.patch.yml')
  writeFileSync(override, JSON.stringify([{ id: 'memoryhub-service-bridge', config: {
    backendUrl: 'http://127.0.0.1:' + backend.address().port, timelineProjectId: projectId, sessionLibraries: true,
  } }]))
  const child = spawn(process.execPath, [
    join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', fileURLToPath(new URL('../bridge.patch.yml', import.meta.url)),
    '--patch', override, '--host', '127.0.0.1', '--port', '0', '--no-open',
  ], {
    cwd: join(runtimeRoot, 'test-workspace'), windowsHide: true,
    env: { ...process.env, DSH_HOME: stateRoot, DSH_AGENTS_HOME: join(stateRoot, 'agents') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let output = ''
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const timeout = setTimeout(() => rejectReady(new Error('Bridge Host startup timed out')), 40000)
  t.after(async () => {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  function collect(data) {
    output += data.toString()
    const match = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match && output.includes('[memoryhub-service-bridge] loaded')) resolveReady(match[1])
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  child.once('error', rejectReady)
  closed.then(() => rejectReady(new Error('Host exited before readiness')))

  try {
    const loginUrl = await ready
    const origin = new URL(loginUrl).origin
    const login = await fetch(loginUrl, { redirect: 'manual' })
    assert.equal(login.status, 303)
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    const unauthenticated = await fetch(`${origin}/api/memoryhub/health`)
    assert.equal(unauthenticated.status, 401)
    const health = await fetch(`${origin}/api/memoryhub/health`, { headers: { Cookie: cookie, Origin: origin } })
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { connected: true, state: 'connected' })
    const timeline = `${origin}/api/memoryhub/timeline`
    const detail = `${origin}/api/memoryhub/event-detail?event_id=${eventId}`
    const sources = `${origin}/api/memoryhub/event-source?event_id=${eventId}&record_offset=2`
    const headers = { Cookie: cookie, Origin: origin }
    assert.equal((await fetch(timeline)).status, 401)
    assert.equal((await fetch(timeline, { method: 'HEAD', headers })).status, 204)
    assert.equal((await fetch(timeline + '?project_id=' + randomUUID(), { headers })).status, 400)
    const pageResponse = await fetch(timeline + '?status=active&order=oldest', { headers })
    assert.equal(pageResponse.status, 200)
    assert.deepEqual(await pageResponse.json(), { project_name: 'Synthetic Timeline', events: [], next_offset: null })
    assert.equal(forwarded.length, 2)
    assert.equal((await fetch(detail)).status, 401)
    assert.equal((await fetch(sources)).status, 401)
    assert.equal((await fetch(detail + '&project_id=' + randomUUID(), { headers })).status, 400)
    assert.equal((await fetch(sources + '&text_offset=-1', { headers })).status, 400)
    const detailPage = await (await fetch(detail, { headers })).json()
    assert.equal(detailPage.status, 'released')
    assert.equal(detailPage.summary.goal, 'Review archived sources')
    assert.equal(JSON.stringify(detailPage).includes('DO_NOT_FORWARD'), false)
    const sourcePage = await (await fetch(sources, { headers })).json()
    assert.equal(sourcePage.records[0].text, 'Original text')
    assert.equal(JSON.stringify(sourcePage).includes('DO_NOT_FORWARD'), false)
    assert.equal(forwarded.length, 4)
    const metadata = `${origin}/api/memoryhub/event-metadata?event_id=${eventId}`
    const post = { method: 'POST', body: JSON.stringify({ expected_updated_at: detailPage.updated_at, changes }) }
    const jsonHeaders = { ...headers, 'Content-Type': 'application/json' }
    assert.equal((await fetch(metadata, { ...post, headers: { 'Content-Type': 'application/json' } })).status, 401)
    assert.equal((await fetch(metadata, { ...post, headers: { ...jsonHeaders, Origin: 'https://foreign.invalid' } })).status, 403)
    assert.equal(forwarded.length, 4)
    const response = await fetch(metadata, { ...post, headers: jsonHeaders })
    assert.equal(response.status, 200)
    const edited = await response.json()
    assert.equal(edited.event_type, 'work')
    assert.deepEqual(edited.tags, ['标签'])
    assert.equal(edited.retained, false)
    assert.deepEqual(edited.summary, detailPage.summary)
    assert.equal(forwarded.length, 5)

    const lifecycle = `${origin}/api/memoryhub/event-lifecycle?event_id=${eventId}`
    const reactivate = { method: 'POST', body: JSON.stringify({ expected_updated_at: edited.updated_at, action: 'reactivate' }) }
    assert.equal((await fetch(lifecycle, { ...reactivate, headers: { 'Content-Type': 'application/json' } })).status, 401)
    assert.equal((await fetch(lifecycle, { ...reactivate, headers: { ...jsonHeaders, Origin: 'https://foreign.invalid' } })).status, 403)
    assert.equal(forwarded.length, 5)
    const lifecycleResponse = await fetch(lifecycle, { ...reactivate, headers: jsonHeaders })
    assert.equal(lifecycleResponse.status, 200)
    const restored = await lifecycleResponse.json()
    assert.equal(restored.status, 'active')
    assert.deepEqual(restored.summary, detailPage.summary)
    assert.equal(forwarded.length, 6)

    const vectorStatus = `${origin}/api/memoryhub/event-vector-index?event_id=${eventId}`
    assert.equal((await fetch(vectorStatus)).status, 401)
    assert.equal(forwarded.length, 6)
    const statusResponse = await fetch(vectorStatus, { headers })
    assert.equal(statusResponse.status, 200)
    assert.deepEqual(await statusResponse.json(), { state: 'pending', failure_stage: null })
    assert.equal(forwarded.length, 7)

    const deleteUrl = `${origin}/api/memoryhub/event-delete?event_id=${eventId}`
    const remove = { method: 'POST', body: JSON.stringify({ expected_updated_at: restored.updated_at }) }
    assert.equal((await fetch(deleteUrl, { ...remove, headers: { 'Content-Type': 'application/json' } })).status, 401)
    assert.equal((await fetch(deleteUrl, { ...remove, headers: { ...jsonHeaders, Origin: 'https://foreign.invalid' } })).status, 403)
    assert.equal(forwarded.length, 7)
    const removed = await fetch(deleteUrl, { ...remove, headers: jsonHeaders })
    assert.equal(removed.status, 204)
    assert.equal(await removed.text(), '')
    assert.equal(forwarded.length, 8)

    const chatTimeline = timeline + '?library_id=' + chatId
    const chatDelete = deleteUrl + '&library_id=' + chatId
    assert.equal((await fetch(chatTimeline)).status, 401)
    assert.equal((await fetch(chatDelete, { ...remove, headers: { ...jsonHeaders, Origin: 'https://foreign.invalid' } })).status, 403)
    const libraryHead = await fetch(timeline, { method: 'HEAD', headers })
    assert.equal(libraryHead.headers.get('X-MemoryHub-Library-Timeline'), 'enabled')
    assert.equal(libraryHead.headers.get('X-MemoryHub-Configured-Project'), projectId)
    assert.equal((await fetch(chatTimeline + '&library_id=' + projectId, { headers })).status, 400)
    assert.equal(forwarded.length, 8)
    const chatPage = await fetch(chatTimeline, { headers })
    assert.equal(chatPage.status, 200)
    assert.equal((await chatPage.json()).project_name, 'Chat')
    assert.equal((await fetch(chatDelete, { ...remove, headers: jsonHeaders })).status, 404)
    assert.equal(new URL(forwarded.at(-1), origin).pathname, `/libraries/${chatId}/events/${eventId}`)

    const location = `${origin}/api/memoryhub/knowledge?action=source-location&filename=guide.md&start_line=7&end_line=9`
    assert.equal((await fetch(location)).status, 401)
    assert.equal(forwarded.includes(knowledgeLocation), false)
    const locatedSource = await fetch(location, { headers })
    assert.equal(locatedSource.status, 200)
    assert.equal((await locatedSource.json()).text, 'Synthetic document source')
    assert.equal(forwarded.at(-1), knowledgeLocation)

    const page = await fetch(origin, { headers: { Cookie: cookie } })
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.ok(html.includes('memoryhub-dsh-service-bridge'), 'Client manifest must include the plugin')
    // Application factories are lazy: their URL belongs to the boot graph,
    // not necessarily to a parser-blocking <script src> element.
    const bootScript = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
      .map(match => match[1]).find(code => code.includes('__DSH_BOOT__'))
    assert.ok(bootScript)
    const pageScope = {}
    pageScope.window = pageScope
    vm.runInNewContext(bootScript, pageScope)
    const entry = pageScope.__DSH_BOOT__.entries.find(item => item.id === 'memoryhub-dsh-service-bridge')
    assert.ok(entry, 'Client manifest must publish the lazy factory URL')
    const bundle = await fetch(new URL(entry.url, origin))
    assert.equal(bundle.status, 200)
    const code = await bundle.text()
    let definition
    vm.runInNewContext(code, { window: { __ModuleLoader__: { load(value) { definition = value } } } })
    assert.equal(definition.id, 'memoryhub-dsh-service-bridge')
    const plugin = definition.factory(request => {
      assert.equal(request, 'react', 'Use the Host shared React instance')
      return {}
    })
    const slots = []
    plugin.apply({ slots: { inject(name, callback) { assert.ok(['shell.overlay', 'conversation.input.dock'].includes(name)); callback() },
      register(entry, Component) { slots.push([entry.id, typeof Component]) } } })
    assert.deepEqual(slots, [['memoryhub-connection-check', 'function'], ['memoryhub-engineering-timeline', 'function'],
      ['memoryhub-session-launcher', 'function'], ['memoryhub-session-library', 'function']])
    await checkKnowledgeComposer(code)
  } catch (error) {
    const redacted = output.replace(/([?&]token=)[^\s"&]+/g, '$1[redacted]')
    throw new Error(`${error.message}\n${redacted.slice(-2000)}`, { cause: error })
  }
})

/** Exercise the Host-served client factory with a native prompt transport double. */
async function checkKnowledgeComposer(code) {
  const sessionId = randomUUID(), grants = [], sent = [], cleared = []
  const requestUuids = [randomUUID(), randomUUID()]
  const requestIds = requestUuids.map(id => knowledgePromptPrefix + id.slice(knowledgePromptPrefix.length))
  let swapReceipt = true
  const hooks = new Map(), components = new Map()
  let factory, cursor, current
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = cursor++, state = current
      if (!state.has(index)) state.set(index, initial)
      return [state.get(index), value => state.set(index, value)]
    },
    useRef(initial) {
      const index = cursor++
      if (!current.has(index)) current.set(index, { current: initial })
      return current.get(index)
    },
    useEffect(effect) { effect() },
  }
  const fetch = async (path, options) => {
    const url = new URL(path, 'http://localhost')
    if (url.pathname.endsWith('/session-libraries')) return new Response(null, { status: 204 })
    if (url.pathname.endsWith('/session-binding')) return Response.json({ session_id: sessionId, library: { name: 'Fixture' } })
    if (url.pathname.endsWith('/prompt-libraries')) return Response.json({ libraries: [] })
    assert.equal(url.pathname, '/api/memoryhub/prompt-library')
    assert.equal(options.method, 'PUT')
    assert.equal(url.searchParams.get('session_id'), sessionId)
    const id = url.searchParams.get('request_id')
    assert.ok(isKnowledgePromptId(id))
    assert.deepEqual(JSON.parse(options.body), { library_id: 'knowledge' })
    grants.push(id)
    const receiptId = swapReceipt ? requestIds.find(other => other !== id) : id
    swapReceipt = false
    return Response.json({ session_id: sessionId, request_id: receiptId, library: { id: 'knowledge' } })
  }
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load(value) { factory = value.factory } } },
    AbortController, URLSearchParams, clearTimeout, fetch, crypto: { randomUUID: () => requestUuids.shift() } })
  factory(() => react).apply({ slots: { inject(_, callback) { callback() },
    register(entry, component) { components.set(entry.id, component) } },
  get: () => ({ binding: () => ({ session: { async prompt(content, mode, signal, id) {
    assert.equal(mode, 'queue')
    sent.push({ id, content: structuredClone(content) })
    return { ok: sent.length > 1 }
  } } }) }) })
  const draft = { phase: 'plain', attachmentIds: [], occurrences: [], draft: 'What is the transfer limit?', draftRev: 4 }
  const label = components.get('memoryhub-session-library')({ sessionId, useInput: select => select(draft),
    inputActions: { setDraft: value => cleared.push(value) } })
  function render(element) {
    if (!hooks.has(element.type)) hooks.set(element.type, new Map())
    current = hooks.get(element.type)
    cursor = 0
    return element.type(element.props)
  }
  function find(tree, matches) {
    if (!tree || typeof tree !== 'object') return
    if (matches(tree)) return tree
    for (const child of tree.children?.flat(Infinity) ?? []) {
      const node = find(child, matches)
      if (node) return node
    }
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  render(label)
  await settle()
  render(label)
  await settle()
  const composer = find(render(label), node => node.type?.name === 'PromptLibrarySend')
  assert.ok(composer)
  const control = (type, test = () => true) => find(render(composer), node => node.type === type && test(node))
  const button = text => control('button', node => node.children.includes(text))
  const selectKnowledge = () => control('select').props.onChange({ target: { value: 'knowledge' } })
  await button('选择本次搜索库').props.onClick()
  selectKnowledge()
  assert.ok(control('span', node => node.children.includes('本轮只开放文档查询工具，会话历史仍可见。')))
  control('input', node => node.props.type === 'checkbox').props.onChange({ target: { checked: true } })
  assert.equal(button('按所选库发送').props.disabled, true)
  control('input', node => node.props.type === 'text').props.onChange({ target: { value: ' Beacon bay ' } })
  await button('按所选库发送').props.onClick()
  assert.deepEqual(sent, [], 'The first request must never queue under the second receipt.')
  await button('重试按所选库发送').props.onClick()
  assert.deepEqual(cleared, [])
  assert.equal(control('input', node => node.props.type === 'text').props.disabled, true)
  await button('重试按所选库发送').props.onClick()
  assert.deepEqual(grants, [sent[0].id, sent[0].id, sent[0].id])
  assert.deepEqual(sent[0], sent[1])
  const question = { type: 'text', text: draft.draft }
  assert.deepEqual(sent[0].content, [question, { type: 'text', text: knowledgeReferenceLabel + 'Beacon bay' }])
  assert.equal(control('input'), undefined)
  selectKnowledge()
  assert.equal(control('input', node => node.props.type === 'checkbox').props.checked, false)
  swapReceipt = true
  await button('按所选库发送').props.onClick()
  assert.equal(sent.length, 2, 'The second request must never queue under the first receipt.')
  await button('重试按所选库发送').props.onClick()
  assert.deepEqual(sent[2].content, [question])
  assert.notEqual(sent[2].id, sent[0].id)
  assert.deepEqual(grants, [requestIds[0], requestIds[0], requestIds[0], requestIds[1], requestIds[1]])
  assert.deepEqual(cleared, ['', ''])
}
