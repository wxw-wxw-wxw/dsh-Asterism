import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { LIBRARY_OVERVIEW_PATH, serveLibraryOverview } from '../src/session-libraries.ts'

const backend = new URL('http://127.0.0.1:41889')
const library = { id: randomUUID(), kind: 'custom', name: 'Notes', root_path: 'PRIVATE_PATH' }
const base = '/libraries/' + library.id
const liveId = 'session-' + randomUUID()
const archivedId = randomUUID()
const ctx = {
  sessions: { get: id => id === liveId ? { header: { id } } : undefined },
  get: key => key === 'sessionTitle' ? { get: () => ({ title: 'Review notes' }) } : undefined,
  sessionPersistence: { stat: async id => id === archivedId ? { header: { id } } : undefined },
}
function call(params = '', body) {
  const path = LIBRARY_OVERVIEW_PATH + '?library_id=' + library.id + params
  const options = body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  return serveLibraryOverview(ctx, new Request(new URL(path, backend), options), backend)
}

test('read only the requested page, keep both session roles and omit bodies and paths', async t => {
  const result = { library_id: library.id, event_count: 2, open_count: 1, sealed_count: 1, released_count: 1,
    record_count: 3, turn_count: 1, estimated_content_bytes: 1402, session_count: 13, next_offset: null,
    sessions: [{ session_id: liveId, bound: true, has_records: true, raw: 'PRIVATE_BODY' },
      { session_id: archivedId, bound: false, has_records: true },
      { session_id: randomUUID(), bound: true, has_records: false }], summary: 'PRIVATE_SUMMARY' }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, undefined)
    if (url.pathname === base) return Response.json(library)
    assert.equal(url.pathname + url.search, base + '/overview?limit=10&offset=10')
    return Response.json(result)
  })
  const response = await call('&offset=10')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const view = await response.json()
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/)
  assert.equal(view.sessions[0].title, 'Review notes')
  assert.deepEqual(view.sessions.map(row => [row.available, row.bound, row.has_records]),
    [[true, true, true], [true, false, true], [false, true, false]])
  result.library_id = randomUUID()
  assert.equal((await call('&offset=10')).status, 503)
})

test('rename is bound to one ID with a name precondition and never retries on conflict', async t => {
  let count = 0
  const command = { name: 'Renamed', expected_name: 'Notes' }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    count++
    assert.equal(url.pathname, base)
    assert.equal(init.method, 'PATCH')
    assert.deepEqual(JSON.parse(init.body), command)
    if (count === 1) return Response.json({ ...library, name: command.name })
    return Response.json({ detail: 'PRIVATE' }, { status: 409 })
  })
  for (const query of ['&offset=0', '&library_id=' + library.id, '&x=1']) assert.equal((await call(query, command)).status, 400)
  assert.equal((await call('', { ...command, kind: 'project' })).status, 400)
  assert.equal((await call('', { name: 'Renamed' })).status, 400)
  assert.equal(count, 0)
  assert.deepEqual(await (await call('', command)).json(), { library: { id: library.id, name: 'Renamed', kind: 'custom' } })
  const conflict = await call('', command)
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { state: 'name-conflict' })
  assert.equal(count, 2)
})
