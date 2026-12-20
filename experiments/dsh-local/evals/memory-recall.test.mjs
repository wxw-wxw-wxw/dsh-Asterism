import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { answers, assess, fixture, requestEvidence, sourceBody, visibleEvent } from './memory-recall.mjs'
import { apply } from './live-memory-recall.ts'

test('frozen expected answers exist only beyond snippets in source, with one task and a six-call cap', () => {
  assert.equal(fixture.maximumLogicalCalls, 6)
  assert.ok(answers.every(word => sourceBody().includes(word)))
  assert.ok(answers.every(word => !sourceBody().slice(0, 400).includes(word)))
  assert.ok(answers.every(word => !(fixture.task + fixture.system).includes(word)))
  assert.equal(fixture.forbiddenMarkers.length, 3)
})

test('visible evidence omits reasoning, provider stream and native injection text', () => {
  const visible = visibleEvent({ type: 'assistant/message', seq: 1, data: { stream: 'PRIVATE_PROVIDER', message: {
    content: [{ type: 'text', text: 'visible' }, { type: 'reasoning', text: 'PRIVATE_REASONING' }] } } })
  assert.ok(!JSON.stringify(visible).includes('PRIVATE_'))
  assert.equal(visibleEvent({ type: 'user/message', data: { source: { kind: 'context-files' }, content: ['PRIVATE_NATIVE'] } }), null)
})

test('request evidence records leak checks and hashes without copying raw native inputs', () => {
  const info = requestEvidence({ system: 'PRIVATE_SYSTEM ' + answers[0],
    messages: [{ role: 'user', content: [{ type: 'text', text: fixture.forbiddenMarkers[0] }] }], tools: [] })
  assert.deepEqual(info.sourceAnswersPresent, [answers[0]])
  assert.deepEqual(info.excludedMarkersPresent, [fixture.forbiddenMarkers[0]])
  assert.ok(!JSON.stringify(info).includes('PRIVATE_SYSTEM'))
})

function completed() {
  const response = (id, value) => ({ type: 'tool/result', data: { message: { toolCallId: id,
    content: [{ type: 'text', text: JSON.stringify(value) }] } } })
  return { callsStarted: 3, beforeSnapshotSha256: 'same', afterSnapshotSha256: 'same',
    requests: [0, 1, 2].map(() => ({ toolNames: ['memory_search', 'memory_read'], finish: 'stop',
      sourceAnswersPresent: [], excludedMarkersPresent: [] })),
    events: [
      { type: 'tool/call', data: { callId: 'search', name: 'memory_search', arguments: '{}' } },
      response('search', { events: [{ summary: 'Lookup originals' }] }),
      { type: 'tool/call', data: { callId: 'source', name: 'memory_read', arguments: '{"mode":"source"}' } },
      response('source', { text: sourceBody() }),
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answers.join(';') + '; 3; 未运行完整测试套件' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ] }
}

test('assessment requires observable search and source evidence, not just a correct-looking answer', () => {
  const report = completed()
  assert.equal(assess(report).mechanicalPass, true)
  report.events = report.events.filter(event => !event.type.startsWith('tool/'))
  assert.equal(assess(report).mechanicalPass, false)
})

for (const change of ['leak', 'over-budget', 'foreign', 'mutation', 'stream-error']) {
  test(`assessment preserves failure for ${change}`, () => {
    const report = completed()
    if (change === 'leak') report.requests[0].sourceAnswersPresent = answers
    if (change === 'over-budget') report.callsStarted = 7
    if (change === 'foreign') report.requests[1].excludedMarkersPresent = [fixture.forbiddenMarkers[0]]
    if (change === 'mutation') report.afterSnapshotSha256 = 'changed'
    if (change === 'stream-error') report.requests[2].finish = 'error'
    assert.equal(assess(report).mechanicalPass, false)
  })
}

for (const started of [false, true]) {
  test(`evaluation cannot dispatch ${started ? 'again after its start marker' : 'without an execution marker'}`, async t => {
    const directory = fileURLToPath(new URL(`../.state/recall-guard-${randomUUID()}/`, import.meta.url))
    mkdirSync(directory)
    if (started) { writeFileSync(join(directory, 'started.json'), '{}'); writeFileSync(join(directory, 'execute.json'), '{}') }
    const listeners = {}, dispose = []
    let calls = 0
    const ctx = { effect: create => dispose.push(create()), on: (name, handler) => { listeners[name] = handler },
      agentDefaultModel: { currentSelection() { calls++; throw new Error('Must not dispatch') } } }
    apply(ctx, { directory, backendUrl: 'http://127.0.0.1:1', live: true })
    t.after(() => dispose.forEach(fn => fn()))
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(calls, 0)
    assert.equal(existsSync(join(directory, 'report.json')), false)
    await assert.rejects(async () => {
      for await (const chunk of listeners['llm/stream']({ purpose: 'session-title' }, () => { calls++; return [] })) void chunk
    }, /auxiliary/)
    assert.equal(calls, 0)
  })
}

test('live runner refuses a missing or previously used run id before service startup', () => {
  const script = fileURLToPath(new URL('../scripts/eval-memory-recall.mjs', import.meta.url))
  const missing = spawnSync(process.execPath, [script, '--live'], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /requires an explicit --run-id/)
  const id = 'guard-' + randomUUID()
  mkdirSync(fileURLToPath(new URL(`../.state/memory-recall-${id}`, import.meta.url)))
  const duplicate = spawnSync(process.execPath, [script, '--live', '--run-id', id], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(duplicate.status, 0)
  assert.match(duplicate.stderr, /EEXIST/)
})
