import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { eventPayloadHash, inspectOperation, PAYLOAD_HASH_FORMAT, SOURCE_KIND } from '../src/index.mjs'

function fixture(t) {
  const projectId = randomUUID(), sessionId = 'synthetic-session', operationId = randomUUID(), eventId = randomUUID()
  const scope = { project_id: projectId, session_id: sessionId }
  const cwd = fileURLToPath(new URL('../../../test-workspace/', import.meta.url))
  const header = { id: sessionId, cwd }, frozen = [{ type: 'session/end-seed', seq: 0, time: 1, data: {} }]
  const evidenceHash = 'a'.repeat(64)
  const event = { seq: 1, time: 20, type: 'user/message', data: { content: [{ type: 'text', text: 'SYNTHETIC_SECRET' }],
    source: { ...scope, operation_id: operationId, event_id: eventId, kind: SOURCE_KIND, version: 1, evidence_sha256: evidenceHash } },
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] }
  const intent = { ...scope, operation_id: operationId, state: 'applying', evidence_sha256: evidenceHash,
    expected_seq: 1, payload_hash_format: PAYLOAD_HASH_FORMAT, expected_payload_sha256: eventPayloadHash(event) }
  const base = `/projects/${projectId}`, op = `${base}/operations/${operationId}`
  const responses = new Map([
    [base, { id: projectId, root_path: cwd }],
    [`${base}/operations/request-gate`, { ...scope, pause: { ...scope, operation_id: operationId, reason_code: 'replacement_unresolved' } }],
    [op, { ...scope, id: operationId, candidate_event_id: eventId, evidence_sha256: evidenceHash }],
    [`${op}/evidence`, { operation_id: operationId, hash_format: 'python-json-v1', evidence_only: true, evidence_sha256: evidenceHash,
      body: { operation_id: operationId, candidate_event_id: eventId, planning_input: { scope: { ...scope, root_path: cwd },
        snapshot: { session: header, inheritedEventCount: 0, events: frozen } } } }],
    [`${op}/application-intent`, intent],
  ])
  const calls = [], reads = { opens: 0, closes: 0, stats: 0 }, log = { revision: 'r1', events: [...frozen, event] }
  const snapshot = () => ({ header, revision: log.revision, formatStatus: 'current', sizeBytes: 512,
    location: { kind: 'jsonl', path: 'synthetic.jsonl' } })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url.pathname, options.method, options.cache])
    assert.ok(responses.has(url.pathname))
    const response = responses.get(url.pathname)
    if (url.pathname.endsWith('/request-gate')) assert.equal(url.searchParams.get('session_id'), sessionId)
    return typeof response === 'function' ? response() : Response.json(response)
  })
  const persistence = {
    async stat(id) { assert.equal(id, sessionId); reads.stats++; return snapshot() },
    async open(id, access) {
      assert.equal(id, sessionId); assert.equal(access, 'read'); reads.opens++
      return { id, access, header, inheritedEventCount: 0,
        async read(offset, size) { assert.equal(offset, 0); assert.ok(size < 5000); return { events: log.events } },
        async close() { reads.closes++ } }
    },
  }
  const run = () => inspectOperation(persistence, { projectId, sessionId, operationId,
    backendUrl: 'http://127.0.0.1:8000', signal: AbortSignal.timeout(3000) })
  return { run, persistence, responses, calls, reads, log, frozen, event, op, base, scope, intent }
}

test('a matching raw record returns only visible evidence and keeps the pause', async t => {
  const f = fixture(t), report = await f.run()
  assert.equal(report.status, 'record_matches_intent')
  assert.equal(report.pause_required, true)
  assert.match(report.observed_event_sha256, /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(report).includes('SYNTHETIC_SECRET'))
  assert.ok(f.calls.every(([, method, cache]) => method === 'GET' && cache === 'no-store'))
  assert.deepEqual(f.reads, { opens: 1, closes: 1, stats: 3 })
  assert.equal(eventPayloadHash({ ...f.event, time: 99 }), f.intent.expected_payload_sha256)
})

test('no record in the observed log does not resolve the operation', async t => {
  const f = fixture(t); f.log.events = f.frozen
  const report = await f.run()
  assert.equal(report.status, 'record_not_observed'); assert.equal(report.pause_required, true)
})

test('a native marker without a saved intent is only an unverified observation', async t => {
  const f = fixture(t); f.responses.set(`${f.op}/application-intent`, null)
  assert.equal((await f.run()).status, 'record_observed_unverified')
})

for (const [name, alter, reason] of [
  ['wrong pause', f => f.responses.get(`${f.base}/operations/request-gate`).pause = null, 'pause_scope_mismatch'],
  ['corrupt prefix', f => f.log.events[0] = { ...f.frozen[0], time: 2 }, 'frozen_prefix_mismatch'],
  ['duplicate ID', f => f.log.events.push({ ...f.event, seq: 2 }), 'duplicate_operation_id'],
  ['different payload', f => f.event.data.content[0].text = 'changed', 'record_does_not_match_intent'],
  ['wrong marker format', f => f.event.data.source.kind = 'memoryhub-history-checkpoint-eval', 'native_record_identity_mismatch'],
  ['wrong disk header', f => {
    const original = f.persistence.stat
    f.persistence.stat = async id => { const stat = await original(id); return { ...stat, header: { ...stat.header, delegationDepth: 1 } } }
  }, 'native_log_unavailable_or_unstable'],
  ['changed disk revision', f => {
    const original = f.persistence.stat
    f.persistence.stat = async id => { if (f.reads.stats === 2) f.log.revision = 'r2'; return original(id) }
  }, 'native_log_unavailable_or_unstable'],
  ['withdrawn basis after reading', f => {
    const value = f.responses.get(`${f.op}/evidence`)
    f.responses.set(`${f.op}/evidence`, () => f.reads.opens ? new Response('', { status: 410 }) : Response.json(value))
  }, 'basis_or_intent_unavailable'],
]) test(`readback fails closed for ${name}`, async t => {
  const f = fixture(t); alter(f)
  const result = await f.run()
  assert.equal(result.reason, reason); assert.equal(result.status, 'inconclusive'); assert.equal(result.pause_required, true)
  assert.equal(f.reads.closes, f.reads.opens)
  if (['wrong pause', 'wrong disk header'].includes(name)) assert.equal(f.reads.opens, 0)
})
