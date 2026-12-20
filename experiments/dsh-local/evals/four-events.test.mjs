import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { makeTurn, flowChecks, expectedFieldChecks } from './four-events.mjs'
import { buildAnalysisInput } from '../plugins/turn-analysis/src/index.ts'
import { apply } from './live-four-events.ts'
import { runTargeted } from './targeted-two.ts'

const fixture = JSON.parse(readFileSync(new URL('./four-events.json', import.meta.url), 'utf8'))
test('frozen case has five analyses with an independent B turn and four A topics', () => {
  assert.deepEqual(fixture.steps.map(step => step.key), ['A1', 'B1', 'A2', 'A3', 'A4'])
  assert.deepEqual(fixture.expectedActions, ['start', 'start', 'switch', 'switch', 'switch'])
  assert.equal(fixture.semanticRubric.length, 6)
})
test('synthetic tool evidence retains pairing, source range and visibility through the production input projection', () => {
  const turn = makeTurn({ id: 'project-fixture', root_path: 'D:/fixture' }, 'session-a', 20,
    fixture.steps.find(step => step.key === 'A3'), { provider: 'fixture', model: 'fixture' })
  assert.ok(turn.events.every((event, index) => event.seq === 20 + index))
  const call = turn.events.find(event => event.type === 'tool/call')
  const result = turn.events.find(event => event.type === 'tool/result')
  assert.equal(call.data.callId, result.data.message.toolCallId)
  const input = buildAnalysisInput({ projectId: turn.projectId, sessionId: turn.sourceHeader.id, current: null, turn })
  assert.ok(input.includes('2 passed in 0.04s'))
  assert.ok(input.includes('没有运行完整测试套件'))
  assert.equal(turn.sourceHeader.memoryhubFixture, fixture.id)
})
test('mechanical assessment cannot report success without all completed analyses', () => {
  const checks = flowChecks({ callsStarted: 1, observations: [], finalAEvents: [] }, fixture)
  assert.equal(checks.fiveCalls, false)
  assert.equal(checks.actions, false)
  assert.equal(checks.phases, false)
})

test('field assessment exposes mismatches instead of changing the frozen expectations', () => {
  const before = JSON.stringify(fixture)
  const checks = expectedFieldChecks([{ key: 'A4', analysis: { event_type: 'architecture', summary: { outcome: 'incomplete' } } }], fixture)
  assert.equal(checks.find(item => item.key === 'A4' && item.field === 'event_type').passed, false)
  assert.equal(checks.find(item => item.key === 'A4' && item.field === 'outcome').passed, true)
  assert.equal(JSON.stringify(fixture), before)
})

for (const started of [false, true]) {
  test(`model evaluation does not dispatch when ${started ? 'a previous start marker exists' : 'the run is not armed'}`, async t => {
    const directory = fileURLToPath(new URL(`../.state/eval-guard-${randomUUID()}/`, import.meta.url))
    mkdirSync(directory)
    if (started) {
      writeFileSync(join(directory, 'started.json'), '{}')
      writeFileSync(join(directory, 'execute.json'), '{}')
    }
    const disposers = []
    let reads = 0
    const ctx = { effect: create => disposers.push(create()), agentDefaultModel: {
      currentSelection() { reads++; throw new Error('A model request must not start') },
    } }
    apply(ctx, { directory, backendUrl: 'http://127.0.0.1:1' })
    t.after(() => disposers.forEach(dispose => dispose()))
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(reads, 0)
    assert.equal(existsSync(join(directory, 'report.json')), false)
  })
}

for (const fail of [false, true]) {
  test(`targeted mode ${fail ? 'stops after one failed call' : 'replays exactly two archived inputs without modifying history'}`, async () => {
    const directory = fileURLToPath(new URL(`../.state/targeted-offline-${randomUUID()}/`, import.meta.url))
    mkdirSync(directory)
    const sourcePath = new URL('../../../evals/results/engineering-four-events-2026-11-07.json', import.meta.url)
    const before = readFileSync(sourcePath, 'utf8')
    const source = JSON.parse(before)
    const keys = ['A2', 'A4']
    let calls = 0
    const ctx = { llm: { prepareCall: async config => {
      const key = keys[calls++]
      const analysis = structuredClone(source.observations.find(item => item.key === key).analysis)
      analysis.event_type = key === 'A2' ? 'chat' : 'work'
      if (key === 'A2') analysis.summary.outcome = 'unverified'
      return { config, stream: async function* () {
        if (fail) { yield { type: 'finish', reason: { kind: 'error' } }; return }
        yield { type: 'text-delta', index: 0, text: JSON.stringify(analysis) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } } }
    const report = { callsStarted: 0, observations: [] }
    const run = () => runTargeted(ctx, { provider: 'fixture', model: 'fixture' }, report, join(directory, 'report.json'), new AbortController().signal)
    if (fail) {
      await assert.rejects(run())
      assert.equal(calls, 1)
    } else {
      await run()
      assert.equal(calls, 2)
      assert.equal(report.state, 'mechanical-pass')
      assert.deepEqual(report.observations.map(item => item.input), keys.map(key => source.observations.find(item => item.key === key).input))
    }
    assert.equal(readFileSync(sourcePath, 'utf8'), before)
  })
}
