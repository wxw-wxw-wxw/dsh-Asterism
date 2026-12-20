import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeTurn, buildAnalysisInput, parseAnalysis, resolveSessionModel } from '../src/index.ts'

const summary = { goal: '排查构建失败', facts: ['已复现'], decisions: [], suggestions: ['建议检查配置'],
  hypotheses: ['配置冲突尚未验证'], outcome: 'incomplete', outcome_detail: '排查被打断', next_steps: ['继续验证'] }
const response = { action: 'start', reason: '首个事件', title: '构建排查', event_type: 'debug', summary }
const header = { version: 4, id: 'session-fixture', cwd: 'D:/fixture', isSeeded: false, createdAt: 1700000000000 }

function input(current = null) {
  return { projectId: 'project-fixture', sessionId: header.id, current,
    turn: { version: 1, projectId: 'project-fixture', sourceHeader: header, turn: 1, startSeq: 0, endSeq: 6, endReason: 'aborted',
      events: [
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续排查构建失败' }] } },
        { type: 'user/message', seq: 2, data: { source: { kind: 'context-files' }, content: [{ type: 'text', text: 'PRIVATE_NATIVE_CONTEXT' }] } },
        { type: 'assistant/message', seq: 3, data: { message: { content: [
          { type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: '建议检查配置，但尚未验证' },
        ] }, stream: [{ opaque: 'PRIVATE_PROVIDER_STREAM' }] } },
        { type: 'tool/call', seq: 4, data: { callId: 'call-fixture', name: 'build', arguments: '{}' } },
        { type: 'tool/result', seq: 5, data: { message: { toolCallId: 'call-fixture', isError: true,
          content: [{ type: 'text', text: 'BUILD_FAILED' }, { type: 'image', opaque: 'PRIVATE_IMAGE' }] } } },
        { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'aborted' } } },
      ] } }
}

function draft() { return { projectId: 'project-fixture', sessionId: header.id,
  title: response.title, event_type: response.event_type, summary: structuredClone(summary) } }

function caller(chunks) {
  const calls = []
  return { calls, llm: { prepareCall: async (config, signal) => {
    calls.push({ config, signal })
    return { config, stream: async function* (options) {
      calls[0].options = options
      for (const chunk of chunks) yield chunk
    } }
  } } }
}

function success(value = response) {
  return [{ type: 'text-delta', index: 0, text: JSON.stringify(value) }, { type: 'finish', reason: { kind: 'stop' } }]
}

test('input contains incremental visible evidence, roles, tool failure and explicit attachment omissions', () => {
  const text = buildAnalysisInput(input())
  const parsed = JSON.parse(text)
  assert.equal(parsed.turn.endReason, 'aborted')
  assert.deepEqual(parsed.turn.evidence.map(item => item.role), ['human', 'assistant', 'tool-call', 'tool-result'])
  assert.equal(parsed.turn.evidence.at(-1).isError, true)
  assert.equal(parsed.turn.evidence.at(-1).nonTextOmitted, true)
  assert.equal(parsed.turn.evidence.at(-1).content[0].text, 'BUILD_FAILED')
  assert.ok(!text.includes('PRIVATE_'))
})

test('desktop summary drops only oversized tool payloads and leaves source, roles and failures intact', () => {
  const data = input()
  const payload = '大型日志'.repeat(9000)
  data.turn.events[5].data.message.content[0].text = payload
  assert.throws(() => buildAnalysisInput(data), /budget/)
  const compacted = buildAnalysisInput(data, 48000, true)
  assert.ok(Buffer.byteLength(compacted) <= 48000)
  const evidence = JSON.parse(compacted).turn.evidence
  assert.deepEqual(evidence.at(-1), { seq: 5, role: 'tool-result', callId: 'call-fixture', isError: true,
    nonTextOmitted: true, payloadOmitted: true })
  assert.deepEqual(evidence.slice(0, -1), JSON.parse(buildAnalysisInput(input())).turn.evidence.slice(0, -1))
  assert.equal(data.turn.events[5].data.message.content[0].text, payload)
  data.turn.events[1].data.content[0].text = payload
  assert.throws(() => buildAnalysisInput(data, 48000, true), /budget/)
})

test('explicit recovery marks omissions in the projection and leaves the entire log untouched', () => {
  const data = input()
  const long = '开头' + '星🌍'.repeat(20000) + '结尾'
  data.turn.events[1].data.content[0].text = long
  data.turn.events[3].data.message.content[1].text = long
  const original = structuredClone(data)
  assert.throws(() => buildAnalysisInput(data, 48000, true), /budget/)
  const result = buildAnalysisInput(data, 48000, true, true)
  assert.ok(Buffer.byteLength(result) <= 48000)
  for (const row of JSON.parse(result).turn.evidence.slice(0, 2)) {
    assert.equal(row.content[0].textOmitted, true)
    assert.match(row.content[0].text, /^开头.*省略.*结尾$/s)
    assert.ok(row.content[0].text.isWellFormed())
  }
  assert.deepEqual(data, original)
  assert.throws(() => buildAnalysisInput(data, 300, true, true), /budget/)
})

test('scope mismatch and byte overflow fail before a model call and never silently truncate', async () => {
  const ctx = caller(success())
  const wrong = input(draft())
  wrong.current.sessionId = 'other-session'
  await assert.rejects(analyzeTurn(ctx, wrong, { provider: 'fixture', model: 'fixture' }), /scope/)
  await assert.rejects(analyzeTurn(ctx, input(), { provider: 'fixture', model: 'fixture' }, { maxInputBytes: 10 }), /budget/)
  assert.equal(ctx.calls.length, 0)
})

test('summary schema preserves incomplete outcome and distinguishes decisions from suggestions', () => {
  const parsed = parseAnalysis(JSON.stringify(response), null)
  assert.equal(parsed.summary.outcome, 'incomplete')
  assert.deepEqual(parsed.summary.decisions, [])
  assert.deepEqual(parsed.summary.suggestions, ['建议检查配置'])
  assert.throws(() => parseAnalysis(JSON.stringify({ ...response, summary: { ...summary, facts: 'not a list' } }), null))
  assert.throws(() => parseAnalysis(JSON.stringify({ ...response, summary: { ...summary, outcome: 'archived' } }), null))
  assert.throws(() => parseAnalysis(JSON.stringify({ ...response, overwriteAnchor: true }), null))
})

test('start/continue/switch actions obey current-event state and continuing metadata stays fixed', () => {
  const current = draft()
  assert.throws(() => parseAnalysis(JSON.stringify({ ...response, action: 'continue' }), null))
  assert.throws(() => parseAnalysis(JSON.stringify(response), current))
  assert.equal(parseAnalysis(JSON.stringify({ ...response, action: 'continue' }), current).action, 'continue')
  assert.throws(() => parseAnalysis(JSON.stringify({ ...response, action: 'continue', event_type: 'chat' }), current))
  const before = structuredClone(current)
  const switched = parseAnalysis(JSON.stringify({ ...response, action: 'switch', title: '聊天', event_type: 'chat' }), current)
  assert.equal(switched.action, 'switch')
  assert.deepEqual(current, before, 'an analysis proposal must not modify the previous event')
})

test('invalid JSON is rejected without returning source/output text; one JSON code fence is accepted', () => {
  assert.throws(() => parseAnalysis('PRIVATE_INVALID_MODEL_OUTPUT', null), error => !error.message.includes('PRIVATE_'))
  assert.throws(() => parseAnalysis(`explanation\n${JSON.stringify(response)}`, null))
  assert.equal(parseAnalysis('```json\n' + JSON.stringify(response) + '\n```', null).action, 'start')
})

test('native model-selection fold reuses this session route across turns and drops adapter-default effort', () => {
  const events = [
    { type: 'model/selection', seq: 0, data: { provider: 'provider-a', model: 'model-a' } },
    { type: 'request/header', seq: 1, data: { header: { config: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }, adapterDefaults: { reasoningEffort: true } } } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'model/selection', seq: 3, data: { provider: 'provider-b', model: 'model-b', reasoningEffort: 'low' } },
  ]
  const snapshot = { session: header, events, inheritedEventCount: 0 }
  assert.deepEqual(resolveSessionModel(snapshot, 2), { provider: 'provider-a', model: 'model-a' })
  assert.deepEqual(resolveSessionModel(snapshot, 3), { provider: 'provider-b', model: 'model-b', reasoningEffort: 'low' })
  assert.throws(() => resolveSessionModel({ ...snapshot, events: [events[2]] }, 0), /No recorded/)
})

test('one auxiliary prepared call has no tools, normal Agent delivery or extra model retry', async () => {
  const ctx = caller(success())
  const route = { provider: 'session-provider', model: 'session-model', reasoningEffort: 'low' }
  const result = await analyzeTurn(ctx, input(), route)
  assert.equal(result.result.summary.outcome, 'incomplete')
  assert.equal(ctx.calls.length, 1)
  assert.deepEqual(ctx.calls[0].config, { ...route, maxTokens: 2048 })
  assert.equal(ctx.calls[0].options.purpose, 'memoryhub-event-analysis')
  assert.equal(ctx.calls[0].options.sessionId, header.id)
  assert.equal(ctx.calls[0].options.tools, undefined)
  assert.equal(ctx.calls[0].options.messages.length, 1)
})

for (const kind of ['max-tokens', 'error', 'aborted', 'tool-calls']) {
  test(`a ${kind} terminal result never becomes a usable summary`, async () => {
    const ctx = caller([...success().slice(0, -1), { type: 'finish', reason: { kind } }])
    await assert.rejects(analyzeTurn(ctx, input(), { provider: 'fixture', model: 'fixture' }), /successfully/)
    assert.equal(ctx.calls.length, 1)
  })
}

test('missing terminal, post-finish data and oversized streaming output are rejected', async () => {
  for (const chunks of [success().slice(0, -1), [...success(), { type: 'text-delta', index: 0, text: 'extra' }],
    [{ type: 'text-delta', index: 0, text: 'x'.repeat(64001) }]]) {
    await assert.rejects(analyzeTurn(caller(chunks), input(), { provider: 'fixture', model: 'fixture' }))
  }
})

test('pre-cancelled analysis does not prepare or dispatch a model request', async () => {
  const controller = new AbortController()
  controller.abort()
  const ctx = caller(success())
  await assert.rejects(analyzeTurn(ctx, input(), { provider: 'fixture', model: 'fixture' }, { signal: controller.signal }))
  assert.equal(ctx.calls.length, 0)
})

test('new-turn retrieval terms pass through the same single analysis call; legacy output remains unchanged', async () => {
  const retrieval = { keywords: ['parseCSV', 'E_CSV_HEADER'], aliases: ['表头错误', '列名不匹配'] }
  const ctx = caller(success({ ...response, retrieval }))
  const result = await analyzeTurn(ctx, input(), { provider: 'fixture', model: 'fixture' })
  assert.deepEqual(result.result.retrieval, retrieval)
  assert.equal(ctx.calls.length, 1)
  assert.match(ctx.calls[0].options.system, /NEW TURN ONLY/)
  assert.deepEqual(parseAnalysis(JSON.stringify(response), null), response)
})

test('retrieval rejects unsupported fields, blank or oversized terms, and invalid list shapes', () => {
  for (const retrieval of [null, [], { keywords: [], aliases: [], confidence: 1 },
    { keywords: 'csv', aliases: [] }, { keywords: [' '], aliases: [] },
    { keywords: ['x'.repeat(97)], aliases: [] }, { keywords: Array(13).fill('csv'), aliases: [] }]) {
    assert.throws(() => parseAnalysis(JSON.stringify({ ...response, retrieval }), null))
  }
})
