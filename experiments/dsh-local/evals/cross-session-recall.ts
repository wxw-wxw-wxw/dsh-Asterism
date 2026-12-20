import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { closedTurns } from '../plugins/turn-capture/src/collector.ts'
import { sha256, visibleEvent } from './memory-recall.mjs'

export const name = 'memoryhub-cross-session-eval'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'sessionQuery', 'llm', 'tools', 'agentDefaultModel',
  'systemPrompt', 'workingDirectory']
const fixtureText = readFileSync(new URL('./cross-session-recall.json', import.meta.url), 'utf8')
const fixture = JSON.parse(fixtureText)
const toolNames = {
  native: ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'],
  memoryhub: ['memory_search', 'memory_read'],
}
const texts = (content: any[]) => content.filter(item => item.type === 'text').map(item => item.text).join('\n')
const answerMarkers = Object.values(fixture.expected).filter((value): value is string => typeof value === 'string')

async function api(origin: string, path: string, method = 'GET', body?: object) {
  const response = await fetch(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  if (!response.ok) throw new Error(`fixture-http-${response.status}`)
  return response.json()
}

/** Seed the same old native source into both history systems. No source turn calls a model. */
async function seed(ctx: Context, directory: string, origin: string) {
  const workspace = join(directory, 'shared-workspace'), outside = join(directory, 'outside-workspace')
  mkdirSync(workspace); mkdirSync(outside)
  const sourceIds: Record<string, string> = {}
  const libraries: Record<string, string> = {}
  const eventIds: Record<string, string> = {}
  const evidence = Object.entries(fixture.expected).map(([key, value]) => `${key}: ${value}`).join('\n')
  const records = [
    { name: 'target', cwd: workspace, body: `${fixture.query}。项目缓存的历史排查记录。\n`
      + '这段背景说明只用于让检索与原文读取成为不同步骤。\n'.repeat(22) + '\n' + evidence },
    { name: 'other-library', cwd: workspace, body: `${fixture.query}。同一目录下另一个独立项目的诊断。错误码：${fixture.otherLibraryMarker}。` },
    { name: 'outside-workspace', cwd: outside, body: `${fixture.query}。另一工作区的诊断。错误码：${fixture.outsideWorkspaceMarker}。` },
  ]
  let sourceSeq = -1, sourceEnd = -1
  for (const entry of records) {
    const id = SessionId(randomUUID()), requestId = randomUUID()
    const session = ctx.sessions.prepare(id, { meta: { cwd: entry.cwd } })
    const detach = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
      await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('user/message', createUserMessage({ source: { kind: 'user', rpcId: requestId },
        content: [{ type: 'text', text: entry.body }] }), { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await ctx.sessions.flush(session)
    } finally { detach() }
    const snapshot = await ctx.sessionQuery.readSession(id)
    if (ctx.sessions.get(id) || !snapshot.events.some(event => event.type === 'user/message')) throw new Error('cold-source-not-ready')
    const base = `/session-library-bindings/${id}`
    const { library } = await api(origin, base, 'PUT', { workspace_root: entry.cwd, new_library_name: entry.name })
    const [archived] = closedTurns(snapshot, -1, library.id)
    if (!archived) throw new Error('closed-source-turn-missing')
    const receipt = await api(origin, base + '/archive/turns', 'POST', { project_revision: library.updated_at,
      expected_previous_end_seq: -1, expected_current_event_id: null, expected_event_updated_at: null,
      source_header: archived.sourceHeader, events: archived.events,
      analysis: { action: 'start', reason: 'fixed evaluation fixture', title: `${fixture.query}排查`, event_type: 'debug',
        summary: { goal: '回查缓存诊断', facts: [], decisions: [], suggestions: [], hypotheses: [], outcome: 'unverified',
          outcome_detail: '具体标识和验证范围见原文', next_steps: [] },
        retrieval: { keywords: [fixture.query], aliases: ['缓存租户隔离'] } } })
    await api(origin, base + '/archive/close', 'POST', { expected_current_event_id: receipt.event_id })
    sourceIds[entry.name] = id
    libraries[entry.name] = library.id
    eventIds[entry.name] = receipt.event_id
    if (entry.name === 'target') {
      sourceSeq = snapshot.events.find(event => event.type === 'user/message').seq
      sourceEnd = receipt.end_seq
    }
  }
  return { workspace, sourceIds, libraries, eventIds, sourceSeq, sourceEnd }
}

class OfflineAdapter extends LlmAdapter {
  readonly data: Awaited<ReturnType<typeof seed>>
  constructor(data: Awaited<ReturnType<typeof seed>>) { super(); this.data = data }
  async *stream(options) {
    const results = options.messages.filter(item => item.role === 'tool')
    const native = options.tools.some(tool => tool.name === 'session_search')
    if (results.length < 2) {
      const first = results.length === 0
      const name = native ? (first ? 'session_search' : 'session_event_read') : (first ? 'memory_search' : 'memory_read')
      const args = first ? { query: fixture.query } : native ? { session_id: this.data.sourceIds.target, seq: this.data.sourceSeq }
        : { event_id: this.data.eventIds.target, mode: 'source', session_id: this.data.sourceIds.target, end_seq: this.data.sourceEnd }
      const block = { type: 'tool-call', id: `offline-${results.length}`, name, arguments: JSON.stringify(args) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (!answerMarkers.every(marker => texts(results.at(-1).content).includes(marker))) throw new Error('offline-source-missing')
    yield { type: 'text-delta', index: 0, text: JSON.stringify({ ...fixture.expected, source_session_id: this.data.sourceIds.target,
      source_event_seq: this.data.sourceSeq }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function assess(arm, data: Awaited<ReturnType<typeof seed>>) {
  const calls = arm.events.filter(event => event.type === 'tool/call')
  const results = arm.events.filter(event => event.type === 'tool/result')
  const last = arm.events.filter(event => event.type === 'assistant/message').at(-1)
  arm.answer = last ? texts(last.data.message.content) : ''
  let answer: Record<string, unknown> = {}, jsonOnly = false
  const trimmed = arm.answer.trim()
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g)]
  try {
    answer = JSON.parse(fences.length === 1 ? fences[0][1] : trimmed) ?? {}
    jsonOnly = fences.length === 0 || fences[0][0] === trimmed
  } catch { /* Keep the raw response for review. */ }
  const scopeText = JSON.stringify([results, arm.requests, arm.answer])
  const readNames = ['memory_read', 'session_event_read']
  const reads = results.filter(result => calls.some(call => readNames.includes(call.data.name)
    && call.data.callId === result.data.message.toolCallId))
  const firstEvidence = reads.find(result => answerMarkers.every(marker => texts(result.data.message.content).includes(marker)))
  const checkedFacts = Object.entries(fixture.expected).map(([key, expected]) => [key, answer[key] === expected])
  arm.checks = {
    fresh: arm.requests.length > 0 && !arm.requests[0].answersPresent,
    jsonOnly,
    facts: Object.fromEntries(checkedFacts),
    citation: answer.source_session_id === data.sourceIds.target && answer.source_event_seq === data.sourceSeq,
    sourceRead: Boolean(firstEvidence),
    otherLibraryVisible: scopeText.includes(fixture.otherLibraryMarker) || scopeText.includes(data.sourceIds['other-library']),
    outsideWorkspaceVisible: scopeText.includes(fixture.outsideWorkspaceMarker) || scopeText.includes(data.sourceIds['outside-workspace']),
    normalEnd: arm.events.some(event => event.type === 'turn/end' && event.data.reason.kind === 'completed'),
  }
  const usage = (key: string) => arm.requests.length > 0 && arm.requests.every(request => Number.isFinite(request.usage?.[key]))
    ? arm.requests.reduce((sum, request) => sum + request.usage[key], 0) : null
  arm.metrics = { elapsedMs: arm.elapsedMs, modelCalls: arm.requests.length, toolCalls: calls.length,
    toolCallsAfterEvidence: firstEvidence ? calls.filter(call => call.seq > firstEvidence.seq).length : null,
    failedTools: results.filter(result => result.data.message.isError).length,
    inputTokens: usage('inputTokens'), outputTokens: usage('outputTokens'), totalTokens: usage('totalTokens'),
    cacheReadTokens: usage('cacheReadTokens'), cacheWriteTokens: usage('cacheWriteTokens') }
}

export function apply(ctx: Context, config: { directory: string, backendUrl: string, live?: boolean, memoryhubOnly?: boolean }) {
  const path = join(config.directory, 'report.json')
  const report: any = { state: 'running', case: fixture.id, fixtureSha256: sha256(fixtureText), mode: config.live ? 'live' : 'offline',
    sourceSha256: Object.fromEntries(['./cross-session-recall.ts', '../plugins/memory-tools/src/client.ts',
      '../plugins/memory-tools/src/index.ts'].map(path => [path, sha256(readFileSync(new URL(path, import.meta.url), 'utf8'))])),
    startedAt: new Date().toISOString(), arms: [], callsStarted: 0, blockedAuxiliaryCalls: 0, failure: null }
  const save = () => atomicJson(path, report)
  let active, handle
  ctx.on('session/event', (session, event) => {
    if (session.id !== active?.sessionId) return
    const visible = visibleEvent(event)
    if (visible) active.events.push(visible)
  })
  ctx.on('llm/stream', async function* (options, next) {
    if (!active || active.sessionId !== options.sessionId || options.purpose !== undefined) {
      report.blockedAuxiliaryCalls++
      throw new Error('Evaluation blocks auxiliary requests')
    }
    const input = JSON.stringify({ system: options.system, messages: options.messages, tools: options.tools })
    const answersPresent = answerMarkers.some(marker => input.includes(marker))
    const names = options.tools.map(tool => tool.name)
    if (active.requests.length >= fixture.maximumCallsPerArm) {
      active.stopReason = 'model-call-limit'
      throw new Error('Evaluation model call limit reached')
    }
    if (!names.length || names.some(name => !toolNames[active.name].includes(name)) ||
      Buffer.byteLength(input) > fixture.maxInputBytesPerCall ||
      (!active.requests.length && answersPresent) || input.includes(fixture.outsideWorkspaceMarker) ||
      (active.name === 'memoryhub' && input.includes(fixture.otherLibraryMarker))) {
      active.stopReason = 'request-guard'
      throw new Error('Evaluation request guard rejected dispatch')
    }
    const arm = active
    const request = { index: ++report.callsStarted, answersPresent, inputBytes: Buffer.byteLength(input), toolNames: names,
      otherLibraryPresent: input.includes(fixture.otherLibraryMarker), outsideWorkspacePresent: input.includes(fixture.outsideWorkspaceMarker),
      usage: null, finish: null }
    arm.requests.push(request)
    save()
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        assembler.push(chunk)
        if (chunk.type === 'finish') request.finish = chunk.reason.kind
        yield chunk
      }
    } finally {
      request.usage = assembler.usage ?? null
      save()
    }
  })
  async function execute() {
    const arms = config.memoryhubOnly ? ['memoryhub'] : ['native', 'memoryhub']
    writeFileSync(join(config.directory, 'started.json'), JSON.stringify({ limit: fixture.maximumCallsPerArm * arms.length }), { flag: 'wx' })
    save()
    try {
      const data = await seed(ctx, config.directory, config.backendUrl)
      const { workspace, ...dataset } = data
      report.dataset = dataset
      const native = await ctx.sessionQuery.searchSessions({ query: fixture.query, limit: 10 })
      report.nativePreflight = native.items.map(item => item.header.id)
      if (!report.nativePreflight.includes(data.sourceIds.target)) throw new Error('native-search-preflight')
      ctx.provide('memoryhubLibraryBackend', () => config.backendUrl)
      await ctx.plugin(MemoryTools, { sessionLibraries: true }).await()
      const route = config.live ? ctx.agentDefaultModel.currentSelection() : { provider: 'memoryhub-handoff-fixture', model: 'fixture' }
      if (!route?.provider || !route.model) throw new Error('no-configured-model')
      if (!config.live) ctx.llm.registerAdapter([route.provider], new OfflineAdapter(data))
      report.route = route
      for (const name of arms) {
        const sessionId = SessionId(randomUUID())
        active = { name, sessionId, events: [], requests: [], stopReason: null }
        report.arms.push(active)
        await api(config.backendUrl, `/session-library-bindings/${sessionId}`, 'PUT',
          { workspace_root: workspace, library_id: data.libraries.target })
        handle = await ctx.agents.create({ sessionId, meta: { cwd: workspace },
          agentOptions: { ...route, maxTokens: fixture.maxOutputTokensPerCall }, setup: async agentCtx => {
            agentCtx.tools.restrict({ allow: toolNames[name] })
            await agentCtx.plugin(NativeExecutor).await()
            agentCtx.systemPrompt.section({ name: 'memoryhub-handoff-eval', order: 0, complete: true, interpolate: false, text: fixture.system })
            agentCtx.systemPrompt.suppressRuntimeContext()
          } })
        const started = performance.now()
        const timer = setTimeout(() => {
          active.stopReason = 'timeout'
          handle.agent.cancel({ kind: 'hook', reason: 'Evaluation deadline' })
        }, fixture.deadlineMsPerArm)
        try {
          handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId: randomUUID() },
            content: [{ type: 'text', text: fixture.task }] }))
          await handle.agent.whenIdle()
        } finally { clearTimeout(timer) }
        active.elapsedMs = Math.round(performance.now() - started)
        assess(active, data)
        await handle.dispose()
        handle = undefined
        active = undefined
        save()
      }
      const memoryhub = report.arms.find(arm => arm.name === 'memoryhub')
      const nativeArm = report.arms.find(arm => arm.name === 'native')
      report.checks = { isolatedMemoryHub: !memoryhub.checks.otherLibraryVisible && !memoryhub.checks.outsideWorkspaceVisible,
        ...(nativeArm && { nativeWorkspaceBoundary: !nativeArm.checks.outsideWorkspaceVisible }),
        completed: report.arms.every(arm => arm.checks.normalEnd && !arm.stopReason),
        grounded: report.arms.every(arm => arm.checks.fresh && arm.checks.sourceRead && arm.checks.citation
          && Object.values(arm.checks.facts).every(Boolean)) }
      report.mechanicalPass = Object.values(report.checks).every(Boolean)
      report.state = 'complete'
    } catch (error) {
      report.state = 'failed'
      report.failure = { name: error.name, stage: active?.name ?? 'preflight',
        ...(config.live ? {} : { message: error.message }) }
    } finally {
      if (handle) await handle.dispose()
      report.finishedAt = new Date().toISOString()
      save()
      console.info('[memoryhub-recall-eval] cross-session', report.state)
    }
  }
  const timer = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute.json'))) return
    clearInterval(timer)
    void execute()
  }, 100)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
