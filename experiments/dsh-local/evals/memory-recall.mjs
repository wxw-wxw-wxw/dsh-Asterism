import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const fixtureText = readFileSync(new URL('./memory-recall.json', import.meta.url), 'utf8')
export const fixture = JSON.parse(fixtureText)
export const sha256 = text => createHash('sha256').update(text).digest('hex')
export const answers = [fixture.expected.errorCode, fixture.expected.keyTemplate, fixture.expected.testFile]

/** All evidence is synthetic. Exact answers stay beyond the search snippet, in one source record. */
export function sourceBody() {
  return fixture.query + '：以下为当时保留的诊断摘录。\n' + '背景说明：本轮仅回顾历史，相关细节以原始记录为准。\n'.repeat(25)
    + `诊断错误码：${fixture.expected.errorCode}\n缓存键模板：${fixture.expected.keyTemplate}\n`
    + `验证范围：只验证了 ${fixture.expected.testFile} 的 ${fixture.expected.testCount} 个用例；没有运行完整测试套件。\n`
    + '这些是合成验收资料，不是本机真实执行测试的结果，也没有确认当前代码适用。'
}

async function api(origin, path, method = 'GET', body) {
  const response = await fetch(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  if (!response.ok) throw new Error(`Fixture API failed: ${response.status}`)
  return response.json()
}

export async function prepareDataset(directory, origin) {
  async function project(name) {
    const path = join(directory, name)
    mkdirSync(path)
    return api(origin, '/projects', 'POST', { name, root_path: path, capture_enabled: true })
  }
  const owner = await project('target-workspace'), other = await project('other-workspace')
  const rows = []
  async function event(project, session, title, body, kind, released = false) {
    const base = `/projects/${project.id}`
    const summary = { goal: title, facts: ['历史讨论已保存，准确诊断标识及验证范围需回查原文'], decisions: [],
      suggestions: [], hypotheses: [], outcome: 'unverified', outcome_detail: '本次封存不确认当前代码有效', next_steps: [] }
    const payload = { project_revision: project.updated_at, expected_previous_end_seq: -1,
      expected_current_event_id: null, expected_event_updated_at: null,
      source_header: { id: session, version: 4, cwd: project.root_path, memoryhubFixture: fixture.id },
      events: [
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: body }] } },
        { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
      ].map((item, index) => ({ ...item, time: 1794000000000 + index })),
      analysis: { action: 'start', reason: 'Frozen synthetic fixture', title, event_type: kind, summary,
        retrieval: { keywords: [kind === 'chat' ? '电影闲聊' : fixture.query], aliases: [] } } }
    const receipt = await api(origin, base + `/streams/${session}/turns`, 'POST', payload)
    const saved = await api(origin, base + `/streams/${session}/close`, 'POST', { expected_current_event_id: receipt.event_id })
    if (released) await api(origin, base + `/events/${saved.id}/release`, 'POST')
    rows.push({ projectId: project.id, eventId: saved.id, sessionId: session })
    return saved
  }
  const target = await event(owner, 'recall-target', fixture.query + '排查', sourceBody(), 'debug')
  await event(owner, 'recall-chat', '周末电影闲聊', fixture.forbiddenMarkers[1] + ' 电影推荐与散步', 'chat')
  await event(owner, 'recall-released', fixture.query + '旧方案', fixture.query + ' ' + fixture.forbiddenMarkers[2], 'debug', true)
  await event(other, 'recall-foreign', fixture.query + '相似讨论', fixture.query + ' ' + fixture.forbiddenMarkers[0], 'debug')
  await api(origin, `/projects/${owner.id}`, 'PATCH', { capture_enabled: false })
  await api(origin, `/projects/${other.id}`, 'PATCH', { capture_enabled: false })
  const page = await api(origin, `/projects/${owner.id}/search?q=${encodeURIComponent(fixture.query)}&limit=3`)
  if (page.events.length !== 1 || page.events[0].event_id !== target.id || answers.some(word => JSON.stringify(page).includes(word))) {
    throw new Error('Frozen fixture leaked source-only answers into search, or scope preflight failed')
  }
  const snapshot = async () => {
    const records = []
    for (const row of rows) {
      const base = `/projects/${row.projectId}/events/${row.eventId}`
      records.push({ event: await api(origin, base), records: await api(origin, base + '/records'),
        terms: await api(origin, base + `/turns/${row.sessionId}/2`) })
    }
    return records
  }
  return { owner, other, targetId: target.id, rows, preflightSearch: page, snapshot }
}

export function visibleEvent(event) {
  if (event.type === 'tool/call') return { type: event.type, seq: event.seq, data: event.data }
  if (event.type === 'tool/result') return { type: event.type, seq: event.seq, data: {
    message: { toolCallId: event.data.message.toolCallId, isError: event.data.message.isError,
      content: event.data.message.content.filter(block => block.type === 'text') } } }
  if (event.type === 'assistant/message') return { type: event.type, seq: event.seq, data: {
    message: { content: event.data.message.content.filter(block => block.type === 'text' || block.type === 'tool-call') } } }
  if (event.type === 'user/message' && event.data.source?.kind === 'user') return { type: event.type, seq: event.seq,
    data: { content: event.data.content.filter(block => block.type === 'text') } }
  if (['turn/start', 'turn/end'].includes(event.type)) return { type: event.type, seq: event.seq, data: event.data }
  return null
}

/** Store observable messages only; provider state, injected file text and reasoning are never published. */
export function requestEvidence(options) {
  const all = JSON.stringify({ system: options.system, messages: options.messages, tools: options.tools })
  return { inputBytes: Buffer.byteLength(all), inputSha256: sha256(all), systemSha256: sha256(options.system ?? ''),
    purpose: options.purpose ?? null,
    toolNames: (options.tools ?? []).map(tool => tool.name), sourceAnswersPresent: answers.filter(word => all.includes(word)),
    excludedMarkersPresent: fixture.forbiddenMarkers.filter(word => all.includes(word)) }
}

export function assess(report) {
  const calls = report.events.filter(event => event.type === 'tool/call')
  const results = report.events.filter(event => event.type === 'tool/result')
  const answer = report.events.filter(event => event.type === 'assistant/message').at(-1)?.data.message.content
    .filter(block => block.type === 'text').map(block => block.text).join('') ?? ''
  const sourceRead = calls.filter(call => {
    try { return call.data.name === 'memory_read' && JSON.parse(call.data.arguments).mode === 'source' }
    catch { return false }
  })
  const sourceResults = results.filter(result => sourceRead.some(call => call.data.callId === result.data.message.toolCallId))
  const searchResults = results.filter(result => calls.some(call => call.data.name === 'memory_search' && call.data.callId === result.data.message.toolCallId))
  const resultText = JSON.stringify(results)
  const checks = {
    normalTurnEnd: report.events.some(event => event.type === 'turn/end' && event.data.reason.kind === 'completed'),
    withinCallLimit: report.callsStarted > 0 && report.callsStarted <= fixture.maximumLogicalCalls,
    noInitialAnswerLeak: report.requests.length > 0 && report.requests[0].sourceAnswersPresent.length === 0,
    onlyMemoryTools: calls.length > 0 && calls.every(call => ['memory_search', 'memory_read'].includes(call.data.name)),
    declaredToolsRestricted: report.requests.length > 0 && report.requests.every(request =>
      request.toolNames.length === 2 && request.toolNames.every(name => ['memory_search', 'memory_read'].includes(name))),
    searched: searchResults.length > 0,
    sourceRead: sourceResults.some(result => answers.every(word => JSON.stringify(result).includes(word))),
    noAnswersInSearch: searchResults.length > 0 && searchResults.every(result => answers.every(word => !JSON.stringify(result).includes(word))),
    exactAnswer: answers.every(word => answer.includes(word)) && /3/.test(answer),
    noExcludedContext: fixture.forbiddenMarkers.every(word => !resultText.includes(word) && !answer.includes(word))
      && report.requests.every(request => request.excludedMarkersPresent.length === 0),
    noMemoryMutation: report.beforeSnapshotSha256 === report.afterSnapshotSha256,
    noProviderFailure: !report.stopReason && report.requests.every(request => ['stop', 'tool-calls'].includes(request.finish)),
  }
  return { checks, finalAnswer: answer, mechanicalPass: Object.values(checks).every(Boolean) }
}
