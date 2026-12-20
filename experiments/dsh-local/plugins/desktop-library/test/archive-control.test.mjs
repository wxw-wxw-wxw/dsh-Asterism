import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { archivePath, serveArchiveStatus } from '../archive-control.mjs'
import { ArchiveRecovery } from '../../turn-capture/src/recovery.ts'

function fixture(t) {
  const id = 'session-' + randomUUID(), libraryId = randomUUID()
  const header = { id, cwd: process.cwd() }
  const ctx = { sessions: { get: () => ({ header }) }, memoryhubLibraryBackend: () => 'http://127.0.0.1:41889' }
  const recovery = new ArchiveRecovery()
  const turn = { turn: 4, endSeq: 90, sourceHeader: header }
  recovery.set(turn, 'paused', 'analysis')
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/session-library-bindings/' + id)
    return Response.json({ session_id: id, workspace_root: header.cwd,
      library: { id: libraryId, name: 'Private project', kind: 'project' } })
  })
  const request = (body, library = libraryId) => serveArchiveStatus(ctx,
    new Request('http://localhost' + archivePath + '?session_id=' + id + '&library_id=' + library,
      body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    (session, target, retryId) => {
      assert.equal(session, id)
      assert.equal(target, libraryId)
      if (retryId && !recovery.request(id, retryId)) return null
      return recovery.status(id)
    })
  return { request, header }
}

test('the recovery endpoint accepts a single approval and returns no source paths or library names', async t => {
  const { request } = fixture(t)
  const view = await request()
  assert.equal(view.headers.get('Cache-Control'), 'no-store')
  const status = await view.json()
  assert.equal(status.phase, 'paused')
  assert.equal(status.issue, 'analysis')
  assert.doesNotMatch(JSON.stringify(status), /cwd|Private project|workspace_root|sourceHeader/)
  const retryId = status.retryId
  assert.equal((await request({ retryId, force: true })).status, 400)
  assert.equal((await request({ retryId }, randomUUID())).status, 409)
  const results = await Promise.all([request({ retryId }), request({ retryId })])
  assert.deepEqual(results.map(r => r.status).sort(), [202, 409])
  assert.equal((await (await request()).json()).phase, 'queued')
})

test('a subagent or a missing session cannot request a retry', async t => {
  const { request, header } = fixture(t)
  const { retryId } = await (await request()).json()
  header.origin = 'subagent'
  assert.equal((await request({ retryId })).status, 404)
  delete header.origin
  header.id = 'session-' + randomUUID()
  assert.equal((await request({ retryId })).status, 404)
})
