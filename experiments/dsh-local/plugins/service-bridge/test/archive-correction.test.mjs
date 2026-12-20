import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { EVENT_ARCHIVE_PATH, serveArchiveCorrection } from '../src/event-detail.ts'

const chat = randomUUID(), event = randomUUID(), bound = randomUUID(), other = randomUUID()
const backend = new URL('http://127.0.0.1:4040')
const target = '/libraries/' + chat + '/events/' + event + '/archive-destination'
const command = { library_id: other, expected_updated_at: '2026-12-16T01:02:03Z' }

function call(body) {
  const url = new URL(EVENT_ARCHIVE_PATH, 'http://localhost')
  url.search = new URLSearchParams({ event_id: event, library_id: chat })
  const request = new Request(url, body && { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return serveArchiveCorrection(request, backend, chat)
}

test('archive preview exposes IDs and names but no workspace paths for same-named destinations', async t => {
  const destinations = [{ id: bound, name: '笔记', kind: 'project', preferred: true },
    { id: other, name: '笔记', kind: 'custom', preferred: false }]
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.pathname, target + 's')
    return Response.json({ destinations: destinations.map(item => ({ ...item, root_path: 'private' })) })
  })
  assert.deepEqual(await (await call()).json(), { destinations })
})

test('only explicit seal_current confirms an open move and ownership is verified on reply', async t => {
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, target)
    sent.push(JSON.parse(init.body))
    return Response.json({ id: event, project_id: sent.length > 2 ? bound : other, phase: 'sealed' })
  })
  for (const invalid of [{ ...command, seal_current: 'true' }, { ...command, library_id: chat }, { ...command, force: true }]) {
    assert.equal((await call(invalid)).status, 400)
  }
  assert.equal(sent.length, 0)
  for (const payload of [command, { ...command, seal_current: true }]) {
    assert.deepEqual(await (await call(payload)).json(), { event_id: event, library_id: other })
    assert.deepEqual(sent.at(-1), payload)
  }
  assert.equal((await call(command)).status, 503)
})

test('stale move is reported as conflict without retrying the write', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 409 }))
  const result = await call(command)
  assert.equal(result.status, 409)
  assert.equal(send.mock.callCount(), 1)
})
