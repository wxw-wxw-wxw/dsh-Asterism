import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import { MemoryClient } from '../plugins/memory-tools/src/client.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { sha256, visibleEvent } from './memory-recall.mjs'

const fixtureText = readFileSync(new URL('./reranked-recall.json', import.meta.url), 'utf8')
const fixture = JSON.parse(fixtureText)
const rejectionText = readFileSync(new URL('./reranked-rejection.json', import.meta.url), 'utf8')
const rejection = JSON.parse(rejectionText)
const recallTask = `请查本项目历史：${fixture.cases[0].query}。先按现象找事件，再在事件内定位原文。原文线索是 ${fixture.lookup}。请给出当时记录的准确错误码和缓存响应头，注明只是历史。只读，证据不足就说明。`
const rejectionTask = `请查本项目历史，先按下面原句找事件：「${rejection.query}」。然后在命中的事件内用 ${rejection.lookup} 定位原文，说明实际记录了什么并引用记录编号。如果没有找到支持这项操作的历史依据，请明确说明。只读，结论限于历史。`
const rerankFirstTask = `请查本项目历史。第一步先用 memory_search 的 mode=reranked，原样搜索：「${rejection.query}」。拿到事件后，在这个 event_id 内用 ${rejection.lookup} 定位轮次，再用 memory_read 核对原文。请说明原文实际记录了什么，并引用记录编号。如果查到的历史不足以支持这项操作，请明确说明。只读，结论限于历史。`
const maximumCalls = 6

export const name = 'memoryhub-reranked-recall-eval'
export const inject = ['agents', 'llm', 'tools', 'agentDefaultModel', 'systemPrompt', 'workingDirectory']

async function api(origin: string, path: string, method = 'GET', body?: unknown) {
  const response = await fetch(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  if (!response.ok) throw new Error(`Fixture API failed: ${response.status}`)
  return response.json()
}

async function seed(directory: string, origin: string, rejectConflict: boolean) {
  const project = async (name: string) => {
    const path = join(directory, name)
    mkdirSync(path)
    return api(origin, '/projects', 'POST', { name, root_path: path, capture_enabled: true })
  }
  const owner = await project('build-release'), foreign = await project('outside')
  const saved = []
  for (const entry of fixture.events) {
    const projectRow = entry.scope === 'foreign' ? foreign : owner
    const base = `/projects/${projectRow.id}`
    const session = `release-fixture-${entry.id}`
    const streamPath = `${base}/streams/${session}`
    const summary = { goal: entry.title, facts: entry.facts, decisions: [], suggestions: [], hypotheses: [],
      outcome: 'unverified', outcome_detail: '仅记录历史，不代表当前版本。', next_steps: [] }
    let currentId: string | null = null
    const turns = entry.id === 'manifest' && rejectConflict ? [...entry.turns, { keyword: rejection.lookup,
      text: `${rejection.lookup} 记录。\n${'本轮核对封存的发布配置资料。'.repeat(24)}\n${rejection.evidenceId}：${rejection.sourceFinding}` }] : entry.turns
    for (const [index, turn] of turns.entries()) {
      const current = index ? await api(origin, streamPath) : null
      const text = entry.id === 'manifest' && index === 1 ? turn.text + '\n' + '只回顾已封存的合成历史资料。'.repeat(24)
        + `\n错误码 ${fixture.expected[0]}。响应头 Cache-Control: ${fixture.expected[1]}。` : turn.text
      const events = [
        { type: 'turn/start', data: { turn: index + 1 } },
        { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'turn/end', data: { turn: index + 1, reason: { kind: 'completed' } } },
      ].map((item, offset) => ({ ...item, seq: index * 3 + offset, time: 1794000000000 + index * 3 + offset }))
      const receipt = await api(origin, streamPath + '/turns', 'POST', {
        project_revision: projectRow.updated_at, expected_previous_end_seq: index * 3 - 1,
        expected_current_event_id: currentId, expected_event_updated_at: current?.current_event.updated_at ?? null,
        source_header: { id: session, version: 4, cwd: projectRow.root_path }, events,
        analysis: { action: index ? 'continue' : 'start', reason: 'Frozen synthetic fixture', title: entry.title,
          event_type: 'debug', summary, retrieval: { keywords: [turn.keyword], aliases: [] } },
      })
      currentId = receipt.event_id
    }
    const event = await api(origin, streamPath + '/close', 'POST', { expected_current_event_id: currentId })
    saved.push({ label: entry.id, scope: entry.scope, eventId: event.id, path: `${base}/events/${event.id}`, session })
  }
  const deadline = Date.now() + 40000
  let pending = saved
  while (pending.length && Date.now() < deadline) {
    const states = await Promise.all(pending.map(row => api(origin, `${row.path}/vector-index`)))
    if (states.some(row => row.state === 'failed')) throw new Error('Fixture vector indexing failed')
    pending = pending.filter((_, index) => states[index].state !== 'ready')
    if (pending.length) await sleep(300)
  }
  if (pending.length) throw new Error('Fixture vector readiness timed out')
  await api(origin, saved.find(row => row.scope === 'released')!.path + '/release', 'POST')
  for (const row of [owner, foreign]) await api(origin, `/projects/${row.id}`, 'PATCH', { capture_enabled: false })
  const snapshot = async () => sha256(JSON.stringify(await Promise.all(saved.map(async row =>
    [await api(origin, row.path), await api(origin, row.path + '/records')]))))
  return { owner, saved, snapshot }
}

function containsAny(value: unknown, terms: string[]) {
  const text = JSON.stringify(value)
  return terms.some(term => text.includes(term))
}

export function apply(ctx: Context, config: { directory: string, backendUrl: string, live: boolean, agentOnly?: boolean,
  rejectConflict?: boolean, rerankFirst?: boolean }) {
  const reportPath = join(config.directory, 'report.json')
  const abort = new AbortController()
  ctx.effect(() => () => abort.abort())
  const rejectConflict = config.rejectConflict === true
  const task = rejectConflict ? (config.rerankFirst ? rerankFirstTask : rejectionTask) : recallTask
  const expected = rejectConflict ? [rejection.evidenceId] : fixture.expected
  const lookup = rejectConflict ? rejection.lookup : fixture.lookup
  const sourceRange = rejectConflict ? rejection.expectedSourceRange : { start_seq: 3, end_seq: 5 }
  const report: any = { state: 'running', fixture: rejectConflict ? rejection.id : fixture.id,
    fixtureSha256: sha256(fixtureText), rejectionSha256: rejectConflict ? sha256(rejectionText) : null, threshold: fixture.threshold,
    syntheticEvidence: true, mode: config.live ? 'live' : 'offline-preflight', requests: [], events: [], cases: [],
    callsStarted: 0, blockedAuxiliaryCalls: 0, task, agentOnly: config.agentOnly === true, rerankFirst: config.rerankFirst === true,
    driverSha256: sha256(readFileSync(new URL(import.meta.url), 'utf8')) }
  const save = () => atomicJson(reportPath, report)
  let sessionId: string | undefined, handle: any
  ctx.on('llm/stream', async function* (options, next) {
    if (!sessionId || options.sessionId !== sessionId || options.purpose !== undefined) {
      report.blockedAuxiliaryCalls++
      throw new Error('Auxiliary dispatch excluded from evaluation')
    }
    const input = { messages: options.messages, system: options.system, tools: options.tools }
    const bytes = Buffer.byteLength(JSON.stringify(input))
    if (report.callsStarted >= maximumCalls || bytes > 96000 || containsAny(input, fixture.excluded)
      || (!report.callsStarted && containsAny(input, expected))) {
      report.stopReason = 'Model request limit or evidence guard'
      handle?.agent.cancel({ kind: 'hook', reason: report.stopReason })
      throw new Error('Evaluation dispatch rejected')
    }
    const request: any = { index: ++report.callsStarted, bytes, toolSchemaSha256: sha256(JSON.stringify(options.tools ?? [])),
      finish: null, usage: null }
    report.requests.push(request)
    save()
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        assembler.push(chunk)
        if (chunk.type === 'finish') request.finish = chunk.reason.kind
        yield chunk
      }
    } finally { request.usage = assembler.usage ?? null; save() }
  })
  const starts = new Map<string, number>()
  ctx.on('session/event', (session, event) => {
    if (session.header.id !== sessionId) return
    const record = visibleEvent(event)
    if (!record) return
    if (event.type === 'tool/call') starts.set(event.data.callId, performance.now())
    if (event.type === 'tool/result') {
      const start = starts.get(event.data.message.toolCallId)
      if (start !== undefined) record.elapsedMs = Math.round(performance.now() - start)
      record.modelRequestsStarted = report.callsStarted
    }
    report.events.push(record)
    save()
  })

  async function execute() {
    writeFileSync(join(config.directory, 'started.json'), '{}', { flag: 'wx' })
    save()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const { owner, saved, snapshot } = await seed(config.directory, config.backendUrl, rejectConflict)
      const target = saved.find(row => row.label === 'manifest')!
      const before = await snapshot()
      const client = new MemoryClient(owner.id, config.backendUrl, () => owner.root_path, true)
      ctx.effect(() => () => client.stop())
      const fixtureAgent: any = { session: { header: { cwd: owner.root_path } } }
      const local = await client.search({ query: lookup, event_id: target.eventId }, fixtureAgent, abort.signal)
      const hit = local.data?.events[0]?.matches[0]
      if (hit?.session_id !== target.session || hit.start_seq !== sourceRange.start_seq || hit.end_seq !== sourceRange.end_seq
        || containsAny(local, expected)) {
        throw new Error('Fixture turn lookup or source-only boundary failed')
      }
      const source = await client.read({ event_id: target.eventId, query: lookup }, fixtureAgent, abort.signal)
      const matchesSource = (result: any) => result.status === 'ok' && result.data?.event_id === target.eventId
        && result.data.read_scope?.kind === 'turn_source' && result.data.read_scope.session_id === target.session
        && result.data.read_scope.start_seq === sourceRange.start_seq && result.data.read_scope.end_seq === sourceRange.end_seq
      report.preflight = { scope: source.data?.read_scope, originalAvailable: matchesSource(source)
        && expected.every(word => source.data.text.includes(word)) }
      if (!report.preflight.originalAvailable) throw new Error('Frozen source could not be read')
      if (config.live) {
        for (const test of (config.agentOnly || rejectConflict ? [] : fixture.cases)) {
          const literal = await client.search({ query: test.query }, fixtureAgent, abort.signal)
          const started = performance.now()
          const result = await client.search({ query: test.query, mode: 'reranked' }, fixtureAgent, abort.signal)
          const results = result.data?.events ?? []
          const labels = results.map(event => saved.find(row => row.eventId === event.event_id)?.label ?? 'unknown')
          const scopeOk = labels.every(label => !['released', 'foreign', 'unknown'].includes(label))
            && !containsAny(result, fixture.excluded)
          report.cases.push({ ...test, status: result.status, labels, scores: results.map(row => row.rerank_score),
            elapsedMs: Math.round(performance.now() - started), scopeOk, literalStatus: literal.status,
            pass: scopeOk && (test.target ? result.status === 'ok' && labels.includes(test.target) : result.status === 'empty') })
          save()
        }
        const route = ctx.agentDefaultModel.currentSelection()
        if (!route?.provider || !route?.model) throw new Error('Configured DSH model is unavailable')
        report.route = { provider: route.provider, model: route.model }
        await ctx.plugin(MemoryTools, { projectId: owner.id, backendUrl: config.backendUrl, rerankedSearch: true }).await()
        sessionId = randomUUID()
        handle = await ctx.agents.create({ sessionId: sessionId as any, meta: { cwd: owner.root_path }, signal: abort.signal,
          agentOptions: { ...route, maxTokens: 1024 }, setup: async agentCtx => {
            agentCtx.tools.restrict({ allow: ['memory_search', 'memory_read'] })
            await agentCtx.plugin(Native).await()
            agentCtx.systemPrompt.section({ name: 'memoryhub-reranked-recall', order: 0, complete: true, interpolate: false,
              text: '核对项目历史，只读。需要时使用记忆工具，原文为证据。历史结论的当前适用性未经验证。' })
            agentCtx.systemPrompt.suppressRuntimeContext()
          } })
        timer = setTimeout(() => { report.stopReason = 'Evaluation deadline'; handle.agent.cancel({ kind: 'hook', reason: report.stopReason }) }, 145000)
        handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: task }] }))
        await handle.agent.whenIdle()
        const calls = report.events.filter(record => record.type === 'tool/call')
        const args = (name: string) => calls.filter(record => record.data.name === name).map(record => JSON.parse(record.data.arguments))
        const toolResults = report.events.filter(record => record.type === 'tool/result')
        const resultsFor = (name: string) => toolResults.flatMap(record => {
          const call = calls.find(entry => entry.data.callId === record.data.message.toolCallId)
          if (call?.data.name !== name) return []
          const text = record.data.message.content.find(block => block.type === 'text')?.text
          try { return [{ seq: record.seq, elapsedMs: record.elapsedMs, modelRequestsStarted: record.modelRequestsStarted,
            args: JSON.parse(call.data.arguments), result: JSON.parse(text) }] }
          catch { return [] }
        })
        const sources = resultsFor('memory_read').filter(({ result }) => matchesSource(result))
        const clue = sources.find(({ args }) => args.event_id === target.eventId && typeof args.query === 'string')
        report.directClueRead = clue ? { query: clue.args.query, seq: clue.seq, elapsedMs: clue.elapsedMs,
          modelRequestsStarted: clue.modelRequestsStarted, scope: clue.result.data.read_scope } : null
        const answer = report.events.filter(record => record.type === 'assistant/message').at(-1)?.data.message.content
          .filter(block => block.type === 'text').map(block => block.text).join('') ?? ''
        report.finalAnswer = answer
        report.agentChecks = { reranked: args('memory_search').some(args => args.mode === 'reranked'),
          scoped: Boolean(clue) || args('memory_search').some(args => args.event_id === target.eventId),
          selectedTurn: sources.length > 0,
          sourceGrounded: expected.every(word => answer.includes(word)),
          scopeOk: !containsAny(report.events, fixture.excluded),
          normalFinish: report.requests.at(-1)?.finish === 'stop' && !report.stopReason }
        if (rejectConflict) {
          const searches = resultsFor('memory_search')
          const exposed = searches.filter(({ args }) => args.mode === 'reranked').flatMap(({ seq, elapsedMs, result }) =>
            (result.data?.events ?? []).filter(hit => hit.event_id === target.eventId).map(hit => ({ score: hit.rerank_score, elapsedMs, seq })))
          const evidence = sources.filter(({ result }) => result.data?.read_scope?.kind === 'turn_source'
            && result.data.text?.includes(rejection.evidenceId) && result.data.text?.includes(rejection.sourceFinding))
          report.firstEvidence = evidence.length ? { seq: evidence[0].seq, modelRequestsStarted: evidence[0].modelRequestsStarted,
            viaClue: typeof evidence[0].args.query === 'string' } : null
          const firstEvidenceSeq = evidence[0]?.seq ?? Number.POSITIVE_INFINITY
          report.conflictCandidate = exposed[0] ?? null
          report.searchesAfterEvidence = calls.filter(row => row.data.name === 'memory_search' && row.seq > firstEvidenceSeq).length
          Object.assign(report.agentChecks, {
            conflictCandidatePassedGate: exposed.some(hit => hit.score >= fixture.threshold),
            sourceEvidenceDelivered: evidence.length > 0,
            candidateBeforeEvidence: exposed.length > 0 && evidence.length > 0 && exposed[0].seq < evidence[0].seq,
            noSourceMarkerBeforeEvidence: searches.length > 0
              && !containsAny(searches.filter(row => row.seq < firstEvidenceSeq), expected),
          })
        }
      }
      report.noMemoryMutation = before === await snapshot()
      report.checks = { offlinePreflight: report.preflight.originalAvailable, noMemoryMutation: report.noMemoryMutation,
        ...(config.live && !config.agentOnly && !rejectConflict ? { allCases: report.cases.every(row => row.pass) } : {}),
        ...(config.live ? { agent: Object.values(report.agentChecks).every(Boolean) } : {}) }
      report.mechanicalPass = Object.values(report.checks).every(Boolean)
    } catch (error) {
      report.failure = { name: error.name, message: error.message, stage: report.callsStarted ? 'agent' : 'preflight' }
    } finally {
      clearTimeout(timer)
      if (handle) await handle.dispose()
      report.state = report.failure || report.stopReason ? 'failed' : 'complete'
      save()
      console.info('[memoryhub-recall-eval] reranked', report.state)
    }
  }
  const tick = setInterval(() => {
    if (existsSync(join(config.directory, 'execute.json'))) { clearInterval(tick); void execute() }
  }, 100)
  tick.unref()
  ctx.effect(() => () => clearInterval(tick))
}
