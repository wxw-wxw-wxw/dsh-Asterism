import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as bridge from '../src/index.ts'
import { serveTimeline, TIMELINE_PATH } from '../src/timeline.ts'
import {
  EVENT_DELETE_PATH, EVENT_DETAIL_PATH, EVENT_LIFECYCLE_PATH, EVENT_METADATA_PATH, EVENT_SOURCE_PATH, EVENT_USAGE_PATH,
  EVENT_VECTOR_INDEX_PATH,
  serveEventRead, serveEventWrite,
} from '../src/event-detail.ts'

const projectId = '00000000-0000-0000-0000-000000000001'
const eventId = '00000000-0000-0000-0000-000000000002'
const timelineRequest = (query = '', options) => new Request('http://localhost' + TIMELINE_PATH + query, options)

async function backend(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('reads only /health and validates the expected response', async t => {
  const origin = await backend(t, (request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, '/health')
    response.end(JSON.stringify({ status: 'ok' }))
  })
  assert.deepEqual(await bridge.checkBackendHealth(origin), { connected: true, state: 'connected' })
})

test('unexpected content is not reported as a healthy backend', async t => {
  const origin = await backend(t, (_, response) => response.end(JSON.stringify({ status: 'other' })))
  assert.deepEqual(await bridge.checkBackendHealth(origin), { connected: false, state: 'invalid-response' })
})

test('upstream failure is reported without leaking its body', async t => {
  const origin = await backend(t, (_, response) => {
    response.writeHead(500)
    response.end('PRIVATE_UPSTREAM_ERROR')
  })
  assert.deepEqual(await bridge.checkBackendHealth(origin), { connected: false, state: 'unavailable' })
})

test('slow service has a bounded timeout', async t => {
  const origin = await backend(t, () => {})
  assert.deepEqual(await bridge.checkBackendHealth(origin, 40), { connected: false, state: 'timeout' })
})

test('configuration cannot redirect the bridge to a remote service or arbitrary path', async () => {
  await assert.rejects(bridge.checkBackendHealth('https://example.com'), /local HTTP origin/)
  await assert.rejects(bridge.checkBackendHealth('http://127.0.0.1:8000/memories'), /local HTTP origin/)
})

test('unload removes the native route contribution', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let route
  let removed = 0
  ctx.reflect.provide('connection', { fetch: { register(value) {
    route = value
    return async () => { removed++ }
  } } })
  const fiber = ctx.plugin(bridge)
  await fiber.await()
  assert.equal(route.path, '/api/memoryhub/health')
  assert.deepEqual(route.methods, ['GET'])
  await fiber.dispose()
  assert.equal(removed, 1)
})

test('timeline HEAD checks the configured feature without reading archive data', async () => {
  const response = await serveTimeline(timelineRequest('', { method: 'HEAD' }), new URL('http://127.0.0.1:1'), projectId)
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('timeline forwards only bounded queries for the configured project and strips unexpected body fields', async t => {
  const origin = await backend(t, (request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, `/projects/${projectId}/timeline?status=released&order=oldest&limit=20&offset=20`)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ project_id: projectId, project_name: 'Allowed', root_path: 'PRIVATE', next_offset: null,
      events: [{ id: eventId, project_id: projectId, title: 'Review', event_type: 'work', status: 'released', phase: 'sealed',
        retained: true, occurred_start_at: null, occurred_end_at: null, created_at: '2026-11-10T00:00:00Z',
        working_summary: 'PRIVATE' }] }))
  })
  const response = await serveTimeline(timelineRequest('?status=released&order=oldest&offset=20'), new URL(origin), projectId)
  assert.equal(response.status, 200)
  const page = await response.json()
  assert.equal(page.project_name, 'Allowed')
  assert.equal(page.events[0].id, eventId)
  assert.equal(JSON.stringify(page).includes('PRIVATE'), false)
})

test('timeline rejects query attempts to change scope and fails closed on a foreign returned event', async t => {
  let calls = 0
  const origin = await backend(t, (_, response) => {
    calls++
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ project_id: projectId, project_name: 'Allowed', events: [{ project_id: eventId,
      title: 'FOREIGN' }], next_offset: null }))
  })
  for (const query of ['?project_id=' + eventId, '?offset=0&offset=1', '?order=outside', '?offset=-1']) {
    assert.equal((await serveTimeline(timelineRequest(query), new URL(origin), projectId)).status, 400)
  }
  assert.equal(calls, 0)
  const response = await serveTimeline(timelineRequest(), new URL(origin), projectId)
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { state: 'unavailable' })
  assert.equal(calls, 1)
})

test('timeline forwards literal search and aware date bounds without accepting invalid filters', async t => {
  let calls = 0
  const origin = await backend(t, (request, response) => {
    calls++
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, `/projects/${projectId}/timeline`)
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      status: 'all', order: 'newest', limit: '20', offset: '0', q: '表头 70%',
      channel: 'aliases', from_time: '2026-11-10T00:00:00+08:00', until_time: '2026-11-11T00:00:00+08:00',
    })
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ project_id: projectId, project_name: 'Allowed', events: [], next_offset: null }))
  })
  for (const query of ['?channel=vector', '?q=%20', '?q=' + 'x'.repeat(201), '?from_time=2026-11-10',
    '?until_time=2026-11-11T00:00:00', '?q=one&q=two']) {
    assert.equal((await serveTimeline(timelineRequest(query), new URL(origin), projectId)).status, 400)
  }
  assert.equal(calls, 0)
  const params = new URLSearchParams({ q: '  表头 70%  ', channel: 'aliases',
    from_time: '2026-11-10T00:00:00+08:00', until_time: '2026-11-11T00:00:00+08:00' })
  assert.equal((await serveTimeline(timelineRequest('?' + params), new URL(origin), projectId)).status, 200)
  assert.equal(calls, 1)
})

test('timeline bounds upstream bytes and omits upstream error text', async t => {
  let unavailable = false
  const origin = await backend(t, (_, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.statusCode = unavailable ? 500 : 200
    response.end(unavailable ? 'PRIVATE_ERROR' : ' '.repeat(140000))
  })
  for (const failed of [false, true]) {
    unavailable = failed
    const response = await serveTimeline(timelineRequest(), new URL(origin), projectId)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { state: 'unavailable' })
  }
})

test('graph metadata stays scoped to requested event IDs and excludes private fields', async t => {
  let extra = false
  const date = '2026-11-10T00:00:00Z'
  const origin = await backend(t, (request, response) => {
    assert.equal(request.url, `/libraries/${projectId}/timeline?status=all&order=newest&limit=20&offset=0&event_type=work&retained=true&activity=true`)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ project_id: projectId, project_name: 'Allowed', next_offset: null,
      activity: { [eventId]: { last_used_at: date, active_days_30d: 5, session_id: 'PRIVATE' },
        ...(extra && { [projectId]: { last_used_at: date, active_days_30d: 1 } }) },
      events: [{ id: eventId, project_id: projectId, title: 'Graph', event_type: 'work', phase: 'sealed',
        status: 'active', retained: true, occurred_start_at: null, occurred_end_at: null, created_at: date }],
    }))
  })
  const query = `?library_id=${projectId}&event_type=work&retained=true&activity=true`
  const request = () => serveTimeline(timelineRequest(query), new URL(origin), projectId, true)
  const good = await request()
  assert.equal(good.status, 200)
  assert.deepEqual((await good.json()).activity, { [eventId]: { last_used_at: date, active_days_30d: 5 } })
  extra = true
  assert.equal((await request()).status, 503)
})

test('event readers reject foreign identities, invalid paths and non-advancing source cursors', async t => {
  let mode = 'foreign', calls = 0
  const origin = await backend(t, (_, response) => {
    calls++
    response.setHeader('Content-Type', 'application/json')
    if (mode === 'stale') response.statusCode = 422
    response.end(JSON.stringify({ project_id: mode === 'foreign' ? eventId : projectId, id: eventId, event_id: eventId,
      records: [], next: { record_offset: 0, text_offset: 0 }, internal: 'PRIVATE' }))
  })
  const get = (path, query) => serveEventRead(new Request(`http://localhost${path}?${query}`), new URL(origin), projectId)
  assert.equal((await get(EVENT_DETAIL_PATH, 'event_id=../health')).status, 400)
  assert.equal((await get(EVENT_SOURCE_PATH, 'event_id=' + eventId + '&event_id=' + projectId)).status, 400)
  assert.equal(calls, 0)
  assert.deepEqual(await (await get(EVENT_DETAIL_PATH, 'event_id=' + eventId)).json(), { state: 'unavailable' })
  mode = 'loop'
  assert.equal((await get(EVENT_SOURCE_PATH, 'event_id=' + eventId)).status, 503)
  mode = 'stale'
  const stale = await get(EVENT_SOURCE_PATH, 'event_id=' + eventId + '&text_offset=2')
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { state: 'cursor-unavailable' })
})

test('vector status reads stay in scope and expose only recognized status and failure stage', async t => {
  let calls = 0
  let payload = { project_id: projectId, event_id: eventId, state: 'failed', failure_stage: 'chroma_verify',
    last_error_code: 'PRIVATE', input_sha256: 'PRIVATE' }
  const origin = await backend(t, (request, response) => {
    calls++
    assert.equal(request.url, `/projects/${projectId}/events/${eventId}/vector-index`)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(payload))
  })
  const get = suffix => serveEventRead(
    new Request(`http://localhost${EVENT_VECTOR_INDEX_PATH}?event_id=${eventId}${suffix ?? ''}`), new URL(origin), projectId)
  for (const query of ['&project_id=' + projectId, '&view_id=' + eventId, '&event_id=' + eventId]) {
    assert.equal((await get(query)).status, 400)
  }
  assert.equal(calls, 0)
  const valid = await get()
  assert.equal(valid.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await valid.json(), { state: 'failed', failure_stage: 'chroma_verify' })
  const original = payload
  for (const invalid of [{ project_id: eventId }, { event_id: projectId }, { state: 'invalid' },
    { failure_stage: 'PRIVATE' }, { state: 'pending' }]) {
    payload = { ...original, ...invalid }
    const result = await get()
    assert.equal(result.status, 503)
    assert.deepEqual(await result.json(), { state: 'unavailable' })
  }
})

test('usage exposes only scoped receipts and records a detail view only when enabled', async t => {
  const time = '2026-11-11T01:02:03Z', writes = []
  const origin = await backend(t, async (request, response) => {
    const eventPath = `/projects/${projectId}/events/${eventId}`
    if (request.method === 'POST') {
      assert.equal(request.url, `/projects/${projectId}/event-usage`)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      writes.push(...JSON.parse(Buffer.concat(chunks)).observations)
      response.writeHead(204).end()
      return
    }
    response.setHeader('Content-Type', 'application/json')
    if (request.url === eventPath + '/usage') {
      response.end(JSON.stringify({ project_id: projectId, event_id: eventId, counts: { user_view: 1, PRIVATE: 42 },
        submitted_counts: {}, recent: [{ kind: 'user_view', session_id: null, observed_at: time, submitted_at: null,
          internal: 'PRIVATE' }] }))
      return
    }
    assert.equal(request.url, eventPath)
    response.end(JSON.stringify({ project_id: projectId, id: eventId, title: 'Event', event_type: 'work',
      phase: 'open', status: 'active', retained: false, tags: [], summary: null, updated_at: time }))
  })
  const get = (path, suffix = '', enabled = false) => serveEventRead(
    new Request(`http://localhost${path}?event_id=${eventId}${suffix}`), new URL(origin), projectId, enabled)
  assert.equal((await get(EVENT_USAGE_PATH, '&project_id=' + projectId)).status, 400)
  assert.equal((await get(EVENT_DETAIL_PATH, '&view_id=invalid', true)).status, 400)
  assert.equal((await get(EVENT_DETAIL_PATH, '&view_id=' + eventId)).status, 200)
  assert.deepEqual(writes, [])
  assert.equal((await get(EVENT_DETAIL_PATH, '&view_id=' + eventId, true)).status, 200)
  const page = await (await get(EVENT_USAGE_PATH)).json()
  assert.deepEqual(writes, [{ kind: 'user_view', event_id: eventId, observation_id: eventId }])
  assert.deepEqual(page, { counts: { user_view: 1 }, submitted_counts: {}, recent: [
    { kind: 'user_view', session_id: null, observed_at: time, submitted_at: null },
  ] })
})

test('event metadata writes require a revision and reject out-of-scope fields before forwarding', async t => {
  let calls = 0
  const version = '2026-11-11T01:02:03.123456Z'
  const origin = await backend(t, async (request, response) => {
    calls++
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, `/projects/${projectId}/events/${eventId}`)
    assert.equal(url.searchParams.get('expected_updated_at'), version)
    assert.equal(request.method, 'PATCH')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { tags: [], retained: false })
    response.writeHead(409, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ detail: 'PRIVATE_CONFLICT' }))
  })
  const request = (body, suffix = '', type = 'application/json') => serveEventWrite(
    new Request(`http://localhost${EVENT_METADATA_PATH}?event_id=${eventId}${suffix}`,
      { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body) }), new URL(origin), projectId)

  const payload = { expected_updated_at: version, changes: { tags: [], retained: false } }
  for (const bad of [
    { changes: { retained: false } }, { ...payload, expected_updated_at: '2026-11-11T01:02:03' },
    { ...payload, changes: {} }, { ...payload, changes: { summary: 'PRIVATE' } },
    { ...payload, changes: { event_type: ' ' } }, { ...payload, changes: { retained: 'false' } },
    { ...payload, changes: { tags: [null] } }, { ...payload, project_id: projectId },
  ]) assert.equal((await request(bad)).status, 400)
  assert.equal((await request(payload, '&project_id=' + projectId)).status, 400)
  assert.equal((await request(payload, '', 'text/plain')).status, 415)
  assert.equal((await request({ ...payload, changes: { tags: ['x'.repeat(66000)] } })).status, 413)
  assert.equal(calls, 0)
  const stale = await request(payload)
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { state: 'event-changed' })
  assert.equal(calls, 1)
})

test('lifecycle writes accept only release and reactivate and verify the upstream result', async t => {
  let calls = 0
  const version = '2026-11-11T01:02:03.123456Z'
  const origin = await backend(t, async (request, response) => {
    calls++
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, `/projects/${projectId}/events/${eventId}/${calls === 1 ? 'reactivate' : 'release'}`)
    assert.deepEqual([...url.searchParams], [['expected_updated_at', version]])
    assert.equal(request.method, 'POST')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    assert.equal(chunks.length, 0)
    response.setHeader('Content-Type', 'application/json')
    if (calls === 3) response.statusCode = 409
    response.end(JSON.stringify({ project_id: projectId, id: eventId, title: 'Fixture', event_type: 'debug',
      phase: 'open', status: 'active', retained: false, tags: [], summary: null, updated_at: version }))
  })
  const request = (body, suffix = '') => serveEventWrite(
    new Request(`http://localhost${EVENT_LIFECYCLE_PATH}?event_id=${eventId}${suffix}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), new URL(origin), projectId)
  const payload = { expected_updated_at: version, action: 'release' }
  for (const invalid of [{ action: 'release' }, { ...payload, action: 'delete' },
    { ...payload, action: '../reactivate' }, { ...payload, project_id: projectId }]) {
    assert.equal((await request(invalid)).status, 400)
  }
  assert.equal((await request(payload, '&project_id=' + projectId)).status, 400)
  assert.equal(calls, 0)

  const restored = await request({ ...payload, action: 'reactivate' })
  assert.equal(restored.status, 200)
  assert.equal((await restored.json()).status, 'active')
  assert.equal((await request(payload)).status, 503)
  const stale = await request(payload)
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { state: 'event-changed' })
  assert.equal(calls, 3)
})

test('delete forwards only the selected event and confirms only an upstream 204', async t => {
  let calls = 0
  const version = '2026-11-11T01:02:03.123456Z'
  const origin = await backend(t, async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    assert.equal(request.method, 'DELETE')
    assert.equal(url.pathname, `/projects/${projectId}/events/${eventId}`)
    assert.deepEqual([...url.searchParams], [['expected_updated_at', version]])
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    assert.equal(chunks.length, 0)
    response.statusCode = [409, 404, 200, 204][calls++]
    response.end(response.statusCode === 204 ? undefined : 'PRIVATE_UPSTREAM_BODY')
  })
  const request = (body, suffix = '') => serveEventWrite(
    new Request(`http://localhost${EVENT_DELETE_PATH}?event_id=${eventId}${suffix}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), new URL(origin), projectId)
  const payload = { expected_updated_at: version }
  for (const invalid of [{}, { ...payload, action: 'delete' }, { ...payload, project_id: projectId },
    { expected_updated_at: '2026-11-11T01:02:03' }]) {
    assert.equal((await request(invalid)).status, 400)
  }
  assert.equal((await request(payload, '&event_id=' + eventId)).status, 400)
  assert.equal((await request(payload, '&project_id=' + projectId)).status, 400)
  assert.equal(calls, 0)

  for (const [status, state] of [[409, 'event-changed'], [404, 'event-unavailable'], [503, 'unavailable']]) {
    const rejected = await request(payload)
    assert.equal(rejected.status, status)
    assert.deepEqual(await rejected.json(), { state })
  }
  const removed = await request(payload)
  assert.equal(removed.status, 204)
  assert.equal(removed.headers.get('Cache-Control'), 'no-store')
  assert.equal(await removed.text(), '')
  assert.equal(calls, 4)
})
