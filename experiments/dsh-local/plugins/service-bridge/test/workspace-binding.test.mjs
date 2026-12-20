import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { servePromptLibrary, serveSessionBinding } from '../src/session-libraries.ts'

const id = 'session-5a4152cf-7b2c-4b72-a9d0-1811da60fc01'
const backend = new URL('http://127.0.0.1:8000')
const library = { id: 'a80049a7-25d6-4070-a089-e553235fb1af', name: '笔记', kind: 'project' }
const source = stripTypeScriptTypes(readFileSync(new URL('../src/workspace-binding-client.ts', import.meta.url), 'utf8'))

// Run the client hook with explicit retries, without waiting on real timers.
function mount(fetch) {
  const state = [], timers = []
  let dispose
  const React = {
    useState(initial) {
      const index = state.length
      state.push(initial)
      return [initial, value => { state[index] = value }]
    },
    useEffect(run) { dispose = run() },
  }
  vm.runInNewContext(source + '\nuseWorkspaceBinding(id)', {
    React, id, URLSearchParams, AbortController, fetch, serviceMessages: new Map(),
    setTimeout(run) { timers.push(run); return run },
    clearTimeout(run) { if (run) timers.splice(timers.indexOf(run), 1) },
  })
  return { state, timers, dispose }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('desktop reads the current lock before editing and never exposes local paths', async t => {
  const ctx = { sessions: { get: () => ({ header: { id, cwd: process.cwd() } }) } }
  let locked = false
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.pathname, '/session-library-bindings/' + id + '/options')
    return Response.json({ session_id: id, workspace_root: process.cwd(), library, locked,
      libraries: locked ? [] : [{ ...library, root_path: process.cwd() }] })
  })
  const request = new Request('http://localhost/?session_id=' + id + '&options=1')
  const read = async () => (await serveSessionBinding(ctx, request, backend, true)).json()
  assert.deepEqual(await read(), { session_id: id, library, locked: false, libraries: [{ ...library, workspace_default: true }] })
  locked = true
  assert.deepEqual(await read(), { session_id: id, library, locked: true, libraries: [] })
  assert.equal((await serveSessionBinding(ctx, request, backend, false)).status, 400)
})

test('desktop denies a forged Knowledge selection before issuing a grant', async () => {
  const request = new Request('http://localhost/?session_id=' + id + '&request_id=6b6e6f77-6c67-4444-8000-222222222222',
    { method: 'PUT', body: JSON.stringify({ library_id: 'knowledge' }) })
  assert.equal((await servePromptLibrary({}, request, backend, true)).status, 403)
})

test('opening an old root session enrolls only its workspace and preserves later manual choices', async t => {
  const ctx = { sessions: { get() {} }, get: () => ({ list: () => [{ path: process.cwd(), title: library.name }] }),
    sessionPersistence: { stat: async () => ({ header: { id, createdAt: 1, cwd: process.cwd() } }) } }
  const writes = []
  let saved
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.pathname, '/session-library-bindings/' + id)
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body)
      writes.push(body)
      saved = { session_id: id, workspace_root: body.workspace_root, library }
    }
    return saved ? Response.json(saved) : Response.json({}, { status: 404 })
  })
  const route = (path, options) => serveSessionBinding(ctx, new Request(new URL(path, 'http://localhost'), options), backend, true)
  const first = mount(route)
  await settle()
  assert.equal(first.state[0].id, library.id)
  assert.deepEqual(Object.keys(writes[0]).sort(), ['workspace_library_name', 'workspace_root'])
  assert.equal(writes[0].workspace_library_name, library.name)
  saved.library = { ...library, name: 'Independent', id: '206968e1-46c6-4781-b102-d4f20f21e12a' }
  const next = mount(route)
  await settle()
  assert.equal(next.state[0].name, 'Independent')
  assert.equal(writes.length, 1)
})

test('unavailable workspace and child session never create a binding', async () => {
  const header = { id, cwd: join(process.cwd(), 'missing-' + id) }
  const ctx = { sessions: { get: () => ({ header }) } }
  const get = () => serveSessionBinding(ctx, new Request('http://localhost/?session_id=' + id), backend, true)
  assert.equal((await (await get()).json()).state, 'workspace-unavailable')
  header.origin = 'subagent'
  assert.equal((await (await get()).json()).state, 'session-excluded')
})

test('a lost binding response rechecks state before writing again', async () => {
  const calls = []
  const view = mount(async (_, options) => {
    calls.push(options.method ?? 'GET')
    if (calls.length === 1) return Response.json({ state: 'unbound', can_auto_bind: true }, { status: 404 })
    if (calls.length === 2) throw new Error('offline')
    return Response.json({ session_id: id, library })
  })
  await settle()
  await view.timers.shift()()
  assert.deepEqual(calls, ['GET', 'PUT', 'GET'])
  assert.equal(view.state[0].id, library.id)
})

test('retries are bounded and cancelled on navigation, conflicts show a specific message', async () => {
  const unavailable = async () => Response.json({ state: 'unavailable' }, { status: 503 })
  const view = mount(unavailable)
  await settle()
  for (let i = 0; i < 3; i++) await view.timers.shift()()
  assert.equal(view.timers.length, 0)
  assert.match(view.state[1], /本地记忆服务/)
  const closing = mount(unavailable)
  const conflict = mount(async () => Response.json({ state: 'binding-conflict' }, { status: 409 }))
  await settle()
  closing.dispose()
  assert.equal(closing.timers.length, 0)
  assert.equal(conflict.timers.length, 0)
  assert.match(conflict.state[1], /工作区不匹配/)
})
