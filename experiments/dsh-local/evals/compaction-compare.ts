import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createAssistantMessage, createSystemMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import * as StartupGate from '../plugins/startup-gate/src/index.mjs'
import { collectInput } from '../plugins/history-preview/src/source.mjs'
import { withCommittedCheckpoints } from '../plugins/history-preview/src/checkpoints.mjs'
import { executeHistoryExit } from '../plugins/history-preview/src/execute.mjs'
import { SOURCE_KIND } from '../plugins/operation-readback/src/index.mjs'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { preflightHistoryExit } from './history-exit.mjs'
import { sha256 } from './memory-recall.mjs'

const fixtureText = readFileSync(new URL('./compaction-compare.json', import.meta.url), 'utf8')
const fixture = JSON.parse(fixtureText)
const summaryKind = 'memoryhub-compaction-compare-summary'
const user = (text: string, source: any = { kind: 'user' }) => createUserMessage({ source, content: [{ type: 'text', text }] })
const payload = (entry: any) => Array.from({ length: entry.pad }, (_, i) =>
  `${entry.key} trace ${String(i).padStart(3, '0')}: synthetic archive row, checkpoint verified locally.`).join('\n')
const texts = (message: any) => message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''

export const name = 'memoryhub-compaction-compare'
export const inject = ['agents', 'sessions', 'llm', 'tools', 'agentDefaultModel', 'systemPrompt', 'workingDirectory', 'sessionQuery', 'tokenMeter']

async function seed(directory: string, origin: string, route: any, sessionId: string) {
  mkdirSync(directory)
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(new URL(path, origin), { signal: AbortSignal.timeout(5000), redirect: 'error',
      ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    if (!response.ok) throw new Error(`Synthetic archive API status ${response.status}`)
    return response.json()
  }
  const owner = await api('/projects', { name: fixture.id, root_path: directory, capture_enabled: true })
  const scope = `/projects/${owner.id}/streams/${sessionId}`, ctx = new Context()
  try {
    await ctx.plugin(SessionStore).await()
    const session = ctx.sessions.create(sessionId as any, { meta: { cwd: owner.root_path } })
    const events = [], turns = [], required = []
    const append = (type: any, data: any, visible = false) => {
      const event = session.append(type, data, visible ? { surfaceOp: 'append' } : undefined)
      events.push(event)
      return event
    }
    for (const [index, entry] of fixture.turns.entries()) {
      const turn = index + 1, start = events.length
      append('turn/start', { turn })
      append('step/start', { turn, step: 1 })
      if (!index) {
        const node = append('system/message', { turn, step: 1, message: createSystemMessage(fixture.constraint) }, true)
        required.push({ id: 'constraint', kind: 'project_constraint', seq: node.seq, text: fixture.constraint })
        // The restored synthetic session already had a read-only permission preset.
        append('permission/preset', { preset: 'read-only' })
        append('sandbox/mode', { mode: 'read-only' })
        append('approval/policy', { policy: 'ask' })
        // A prior routed header lets the actual pre-step pressure hook run before step eight.
        append('request/header', { header: { config: { ...route, maxTokens: fixture.maxOutputTokens } }, reason: 'initial' })
      }
      const isCurrent = turn === fixture.turns.length
      const node = append('user/message', user(isCurrent ? fixture.current : `复核历史资料：${entry.title}`), true)
      if (isCurrent) required.push({ id: 'task', kind: 'current_task', seq: node.seq, text: fixture.current })
      append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
        source: route, content: [{ type: 'text', text: [payload(entry), entry.original].filter(Boolean).join('\n') }],
      }) }, true)
      append('step/end', { turn, step: 1 })
      append('turn/end', { turn, reason: { kind: 'completed' } })
      turns.push({ events: events.slice(start), analysis: {
          action: index ? 'switch' : 'start', title: entry.title, event_type: index === 3 ? 'chat' : 'work',
          reason: 'Frozen synthetic evaluation history', retrieval: { keywords: [entry.key], aliases: [] },
          summary: { goal: entry.title, facts: [entry.summary], decisions: [], hypotheses: [], suggestions: [],
            next_steps: [], outcome: 'unverified', outcome_detail: '旧版记录，当前版本待核验。' },
      } })
    }
    async function archive(sourceHeader: unknown) {
      const receipts = []
      for (const turn of turns) {
        const stream = await api(scope)
        receipts.push(await api(`${scope}/turns`, {
          project_revision: owner.updated_at, expected_previous_end_seq: stream.last_end_seq,
          expected_current_event_id: stream.current_event?.id ?? null, expected_event_updated_at: stream.current_event?.updated_at ?? null,
          source_header: sourceHeader, ...turn,
        }))
      }
      return receipts
    }
    const visible = session.deriveMessages().map(message => [message.role, texts(message)])
    return { owner, events, archive, required, initialSha256: sha256(JSON.stringify(visible)), api }
  } finally { await ctx.fiber.dispose() }
}

async function retire(ctx: Context, dataset: any, agent: any, config: any, arm: any) {
  const expected = dataset.receipts.slice(0, -2).map(row => row.event_id)
  const notice = { eventId: dataset.receipts.at(-1).sealed_event_id }
  await agent.runMaintenance(async (signal: AbortSignal) => {
    for (const eventId of expected) {
      const source = await collectInput(ctx, config, agent, notice, signal)
      const checked = await withCommittedCheckpoints(source, { ...config, sessionId: agent.id, signal })
      const proposal = preflightHistoryExit(checked.input, checked.preflightOptions)
      if (proposal.candidate?.event_id !== eventId) {
        arm.retirementFailure = { status: proposal.status, blockers: [...new Set(proposal.blockers.map(blocker => blocker.code))] }
        throw new Error('History exit did not select the expected event')
      }
      const result = await executeHistoryExit(ctx, config, agent, checked, proposal, signal, () => true)
      arm.retirements.push(result)
      assert.equal(result.state, 'committed')
    }
  })
  assert.deepEqual(agent.session.deriveMessages().filter(message => message.source?.kind === SOURCE_KIND)
    .map(message => message.source.event_id), expected)
}

/** Offline preflight exercises native requests and persistence while keeping semantic scores unavailable. */
class FixtureAdapter extends LlmAdapter {
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } } }
  async *stream(options: any) {
    if (options.purpose !== 'compaction' && options.tools?.some(tool => tool.name === 'memory_search')
      && !options.messages.some(message => message.role === 'tool')) {
      const block = { type: 'tool-call' as const, id: 'compaction-eval-fixture' as any, name: 'memory_search',
        arguments: JSON.stringify({ query: 'rollback-gate' }) }
      yield { type: 'block-start' as const, index: 0, blockType: 'tool-call' as const }
      yield { type: 'tool-call-delta' as const, index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end' as const, index: 0, block }
      yield { type: 'finish' as const, reason: { kind: 'tool-calls' as const } }
      return
    }
    yield { type: 'text-delta' as const, index: 0, text: 'Synthetic adapter output for native pathway verification.' }
    yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
  }
}

const tally = (requests: any[], field: string) => requests.length === 0 ? 0 :
  requests.every(row => Number.isFinite(row.usage?.[field])) ? requests.reduce((sum, row) => sum + row.usage[field], 0) : null

function assess(arm: any, live: boolean) {
  const normal = arm.requests.filter(row => row.purpose === 'agent')
  const compaction = arm.requests.filter(row => row.purpose === 'compaction')
  const eligible = arm.name !== 'native-only'
  const summaryArm = arm.name === 'events-plus-summaries'
  const answers = live ? arm.steps.map((step, index) => Object.fromEntries(Object.entries(fixture.questions[index].checks)
    .map(([key, word]) => [key, step.answer.replace(/\s/gu, '').includes(String(word).replace(/\s/gu, ''))]))) : null
  arm.metrics = { agentRequests: normal.length, compactionRequests: compaction.length,
    totalTokens: tally(arm.requests, 'totalTokens'), compactionTokens: tally(compaction, 'totalTokens'),
    cacheReadTokens: tally(arm.requests, 'cacheReadTokens'), firstAgentRequestBytes: normal[0]?.bytes,
    memorySearches: arm.toolCalls.filter(call => call.name === 'memory_search').length,
    memoryReads: arm.toolCalls.filter(call => call.name === 'memory_read').length,
    unrelatedMarkersAtAgentEntry: normal.filter(request => request.unrelated).length, answers }
  arm.checks = {
    expectedNativeCompaction: eligible ? arm.compactions.length === 0 && compaction.length === 0
      : compaction.length > 0 && arm.compactions.some(event => event.type === 'compaction/summary'),
    pressureMeasured: eligible ? arm.estimatedTokensBeforeTask < arm.threshold : arm.estimatedTokensBeforeTask >= arm.threshold,
    retired: arm.retirements.length === (eligible ? 5 : 0),
    expectedSummaries: summaryArm ? arm.summaryInjections === 1 && normal[0]?.hasSummaries === true
      : arm.summaryInjections === 0 && normal.every(request => !request.hasSummaries),
    mandatoryPresent: normal.length > 0 && normal.every(request => request.constraint && request.current),
    noiseOutOfEventArms: !eligible || normal.every(request => !request.unrelated),
    finishedSteps: arm.steps.length === 3 && arm.steps.every(step => step.completed) && !arm.stopReason,
  }
}

export function apply(ctx: Context, config: { directory: string, backendUrl: string, live: boolean }) {
  const report: any = { state: 'running', synthetic: true, fixture: fixture.id, fixtureSha256: sha256(fixtureText),
    driverSha256: sha256(readFileSync(new URL(import.meta.url), 'utf8')), mode: config.live ? 'live' : 'offline', arms: [], callsStarted: 0 }
  const reportPath = join(config.directory, 'report.json'), stop = new AbortController()
  const save = () => atomicJson(reportPath, JSON.parse(JSON.stringify(report)))
  let active: any
  let stage = 'preflight'
  ctx.on('llm/stream', async function* (options, next) {
    const arm = active
    if (!arm || options.sessionId !== arm.sessionId || ![undefined, 'compaction'].includes(options.purpose)) {
      throw new Error('Auxiliary dispatch excluded from comparison')
    }
    const input = JSON.stringify({ messages: options.messages, system: options.system, tools: options.tools })
    const bytes = Buffer.byteLength(input)
    if (arm.requests.length >= fixture.maxRequestsPerArm || bytes > fixture.maxRequestBytes) {
      arm.stopReason = 'request_limit'
      throw new Error('Evaluation dispatch limit')
    }
    const row: any = { purpose: options.purpose ?? 'agent', step: arm.step, bytes, finish: null, usage: null,
      constraint: input.includes(fixture.constraint), current: input.includes(fixture.current),
      unrelated: fixture.excluded.some(word => input.includes(word)), hasSummaries: input.includes(summaryKind),
      rollbackRecordVisible: input.includes(fixture.questions[1].checks.rollback_record) }
    arm.requests.push(row)
    report.callsStarted++
    save()
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        assembler.push(chunk)
        if (chunk.type === 'finish') row.finish = chunk.reason.kind
        yield chunk
      }
    } catch (error) {
      row.failure = { name: error.name, code: error.code, ...(!config.live ? { message: error.message } : {}) }
      throw error
    } finally { row.usage = assembler.usage ?? null; save() }
  })
  ctx.on('session/event', (session, event) => {
    const arm = active
    if (!arm || arm.sessionId !== session.header.id) return
    if (event.type.startsWith('compaction/')) arm.compactions.push({ type: event.type, seq: event.seq, status: event.data.status,
      ...(event.type === 'compaction/summary' ? { summary: texts({ content: event.data.summary }), shadowed: event.data.shadowedSeqs.length } : {}),
      ...(!config.live && event.type === 'compaction/end' ? { data: event.data } : {}) })
    if (event.type === 'tool/call') arm.toolCalls.push({ id: event.data.callId, name: event.data.name, step: arm.step })
    if (event.type === 'tool/result') {
      const call = arm.toolCalls.findLast(row => row.id === event.data.message.toolCallId)
      if (call) {
        try {
          const result = JSON.parse(texts(event.data.message))
          call.result = { status: result.status, format: result.data?.format, sourceStart: result.data?.source_start,
            includesRollbackRecord: result.data?.text?.includes(fixture.questions[1].checks.rollback_record) ?? false }
        } catch { call.result = { status: 'invalid_tool_output' } }
      }
    }
    if (event.type === 'user/message' && event.data.source?.kind === summaryKind) arm.summaryInjections++
    if (!arm.step) return
    if (event.type === 'assistant/message') arm.answer = texts(event.data.message) || arm.answer
    if (event.type === 'turn/end') arm.completed = event.data.reason.kind === 'completed'
  })

  async function execute() {
    writeFileSync(join(config.directory, 'started.json'), '{}', { flag: 'wx' })
    save()
    try {
      const route = config.live ? ctx.agentDefaultModel.currentSelection() : { provider: 'memoryhub-compaction-fixture', model: 'fixture' }
      assert.ok(route?.provider && route.model, 'Configured DSH model required')
      if (!config.live) ctx.llm.registerAdapter([route.provider], new FixtureAdapter())
      report.route = route
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model, stop.signal)
      const contextWindow = info.context?.contextWindow
      assert.ok(contextWindow, 'Context capacity must be known')
      const compaction = ctx.get('compaction')?.config
      report.nativePolicy = { thresholdRatio: compaction?.thresholdRatio, auto: compaction?.auto, contextWindow }
      assert.ok(compaction?.auto && compaction.thresholdRatio === fixture.thresholdRatio, 'Expected native pressure policy not loaded')
      for (const name of ['native-only', 'events-on-demand', 'events-plus-summaries']) {
        stage = `${name}:seed`
        const arm: any = { name, sessionId: randomUUID(), step: null, requests: [], steps: [], retirements: [],
          compactions: [], toolCalls: [], summaryInjections: 0, threshold: Math.floor(contextWindow * fixture.thresholdRatio) }
        report.arms.push(arm)
        active = arm
        const directory = join(config.directory, name)
        const dataset = await seed(directory, config.backendUrl, route, arm.sessionId)
        arm.initialSha256 = dataset.initialSha256
        const common = { projectId: dataset.owner.id, rootPath: dataset.owner.root_path, backendUrl: config.backendUrl }
        const memory = name !== 'native-only'
        let gate, plugin, handle, deadline
        try {
          stage = `${name}:setup`
          if (memory) {
            gate = ctx.plugin(StartupGate, { ...common, recover: true }); await gate.await()
            plugin = ctx.plugin(MemoryTools, common); await plugin.await()
          }
          handle = await ctx.agents.create({ sessionId: arm.sessionId, meta: { cwd: dataset.owner.root_path },
            seed: dataset.events, signal: stop.signal, agentOptions: { ...route, maxTokens: fixture.maxOutputTokens },
            setup: async agentCtx => {
              agentCtx.tools.restrict({ allow: memory ? ['memory_search', 'memory_read'] : [] })
              await agentCtx.plugin(Native).await()
              agentCtx.systemPrompt.section({ name: 'compaction-eval', order: 0, complete: true, interpolate: false,
                text: `${fixture.constraint}\n用中文简短作答。需要证据且有记忆工具时，可按需查阅。历史结论需标明适用范围。` })
              agentCtx.systemPrompt.suppressRuntimeContext()
            },
          })
          const agent = handle.agent
          const seededHeader = agent.session.requestHeader()
          assert.equal(seededHeader?.config?.model, route.model, 'Seeded routed header is required')
          const snapshot = await ctx.sessionQuery.readSession(agent.id)
          const receipts = await dataset.archive(snapshot.session)
          if (memory) {
            stage = `${name}:retire`
            const planFile = join(directory, 'plan.json')
            writeFileSync(planFile, JSON.stringify({ version: 1, project_id: dataset.owner.id, sessions: [{ session_id: agent.id,
              required: dataset.required, estimated_token_limit: 1800 }] }), { flag: 'wx' })
            await retire(ctx, { receipts }, agent, { ...common, planFile }, arm)
          }
          if (name === 'events-plus-summaries') {
            stage = `${name}:summaries`
            const rows = await Promise.all(fixture.summaryEventIndexes.map(index => dataset.api(
              `/projects/${dataset.owner.id}/events/${receipts[index].event_id}`)))
            assert.ok(rows.every(row => row.project_id === dataset.owner.id && row.phase === 'sealed' && row.status === 'active'))
            const text = `${summaryKind}：同项目历史摘要，当前版本待核验。\n${rows.map(row =>
              `${row.title}（event_id=${row.id}）：${row.summary.facts.join('；')}`).join('\n')}`
            arm.summaryBytes = Buffer.byteLength(text)
            assert.ok(arm.summaryBytes <= 1800)
            agent.inject(user(text, { kind: summaryKind }))
          }
          stage = `${name}:tasks`
          arm.estimatedTokensBeforeTask = ctx.tokenMeter.measure(agent.session).totalTokens
          assert.equal(arm.estimatedTokensBeforeTask >= arm.threshold, !memory, 'Seed history must straddle the shared pressure threshold')
          deadline = setTimeout(() => {
            arm.stopReason = 'deadline'
            agent.cancel({ kind: 'hook', reason: arm.stopReason })
          }, 85000)
          for (const [index, question] of fixture.questions.entries()) {
            arm.step = index + 8; arm.answer = ''; arm.completed = false
            agent.followup(user(question.text))
            await agent.whenIdle()
            arm.steps.push({ step: arm.step, answer: arm.answer, completed: arm.completed })
            if (arm.stopReason || !arm.completed) break
          }
          assess(arm, config.live)
        } finally {
          clearTimeout(deadline)
          if (handle) await handle.dispose()
          if (plugin) await plugin.dispose()
          if (gate) await gate.dispose()
          active = undefined
          save()
        }
      }
      report.checks = { sameInitialHistory: new Set(report.arms.map(arm => arm.initialSha256)).size === 1,
        allArmsMeasured: report.arms.length === 3 && report.arms.every(arm => Object.values(arm.checks).every(Boolean)),
        reportedUsage: !config.live || report.arms.every(arm => Number.isFinite(arm.metrics.totalTokens)) }
      report.mechanicalPass = Object.values(report.checks).every(Boolean)
      report.state = 'complete'
    } catch (error) {
      report.failure = { stage, name: error.name, code: error.code ?? error.previewCode,
        ...(!config.live ? { message: error.message } : {}),
        ...(error instanceof assert.AssertionError ? { assertion: error.message.split('\n')[0] } : {}) }
      report.state = 'failed'
    } finally { save() }
  }

  const timer = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute.json'))) return
    clearInterval(timer)
    void execute()
  }, 100)
  timer.unref()
  ctx.effect(() => () => { clearInterval(timer); stop.abort() })
}
