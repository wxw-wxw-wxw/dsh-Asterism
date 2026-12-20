import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { answers, assess, fixture, fixtureText, prepareDataset, requestEvidence, sha256, visibleEvent } from './memory-recall.mjs'
import { archiveText, assessManualPackage, bindManualPackage, caseText, inspectPackage, manualPlan,
  packageCase, PACKAGE_SOURCE_KIND } from './manual-package-agent.mjs'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memoryhub-manual-package-eval': { kind: 'memoryhub-manual-package-eval', packageSha256: string }
  }
}

export const name = 'memoryhub-memory-recall-eval'
export const inject = ['agents', 'llm', 'tools', 'agentDefaultModel', 'systemPrompt', 'workingDirectory']

/** The same Agent loop and tools run offline first; only the adapter is replaced. */
class FixtureAdapter extends LlmAdapter {
  calls = 0
  binding: any
  constructor(binding?: any) { super(); this.binding = binding }
  async *stream(options: any) {
    options.signal.throwIfAborted()
    const call = ++this.calls
    if (this.binding) {
      if (call === 1) {
        const block = { type: 'tool-call' as const, id: 'package-fixture-read' as any, name: 'memory_read',
          arguments: JSON.stringify(this.binding.payload.historical_events[0].read_refs[0]) }
        yield { type: 'tool-call-delta' as const, index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end' as const, index: 0, block }
        yield { type: 'finish' as const, reason: { kind: 'tool-calls' as const } }
      } else {
        yield { type: 'text-delta' as const, index: 0, text: `任务 ${packageCase.expectedTaskId}。根据合成历史原文：${answers.join('；')}，仅 3 个用例，未运行完整测试套件；当前代码未核验。` }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
      return
    }
    if (call <= 2) {
      const toolResult = [...options.messages].reverse().find(message => message.role === 'tool')
      const page = toolResult ? JSON.parse(toolResult.content.find(block => block.type === 'text').text) : null
      const name = call === 1 ? 'memory_search' : 'memory_read'
      const args = call === 1 ? { query: fixture.query } : { event_id: page.data.events[0].event_id, mode: 'source' }
      const block = { type: 'tool-call' as const, id: `fixture-call-${call}` as any, name, arguments: JSON.stringify(args) }
      yield { type: 'block-start' as const, index: 0, blockType: 'tool-call' as const }
      yield { type: 'tool-call-delta' as const, index: 0, id: block.id, name, argumentsDelta: block.arguments }
      yield { type: 'block-end' as const, index: 0, block }
      yield { type: 'finish' as const, reason: { kind: 'tool-calls' as const } }
    } else {
      yield { type: 'text-delta' as const, index: 0, text: `根据历史原文：${answers.join('；')}，仅验证 3 个用例，未运行完整测试套件；未确认当前代码有效。` }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
}

export function apply(ctx: Context, config: { directory: string, backendUrl: string, live?: boolean, manualPackage?: boolean }) {
  const path = join(config.directory, 'report.json')
  const abort = new AbortController()
  ctx.effect(() => () => abort.abort())
  let expectedSession: string | undefined
  let handle: any
  let binding: any, activeDataset: any
  const report: any = { case: config.manualPackage ? packageCase.id : fixture.id, state: 'running', mode: config.live ? 'live' : 'offline-fixture',
    fixtureSha256: sha256(fixtureText), caseDefinition: fixture, syntheticEvidence: true, productionDatabaseTouched: false,
    packageCaseDefinition: config.manualPackage ? packageCase : null,
    packageCaseSha256: config.manualPackage ? sha256(caseText) : null,
    sourceSha256: Object.fromEntries(['./live-memory-recall.ts', './memory-recall.mjs', './manual-package-agent.mjs', './manual-package.mjs',
      './manual-package.json', './manual-package-agent.json',
      '../plugins/memory-tools/src/index.ts', '../plugins/memory-tools/src/client.ts'].map(path =>
      [path, sha256(readFileSync(new URL(path, import.meta.url), 'utf8'))])),
    callsStarted: 0, blockedAuxiliaryCalls: 0, requests: [], events: [] }
  const save = () => atomicJson(path, report)
  const stop = (reason: string) => {
    report.stopReason ??= reason
    handle?.agent.cancel({ kind: 'hook', reason })
  }
  ctx.on('llm/stream', async function* (options, next) {
    if (!expectedSession || options.sessionId !== expectedSession || options.purpose !== undefined) {
      report.blockedAuxiliaryCalls++
      throw new Error('Evaluation forbids auxiliary model dispatch')
    }
    const evidence: any = requestEvidence(options)
    if (binding) {
      try {
        binding.assertCurrent(await activeDataset.snapshot())
        Object.assign(evidence, inspectPackage(options, binding), { selectedStateVerified: true })
        if (evidence.packageOccurrences !== 1) throw new Error('Package missing or duplicated')
      } catch {
        stop('Manual package delivery or current-state check failed')
        save()
        throw new Error('Evaluation package guard rejected dispatch')
      }
    }
    if (report.stopReason || report.callsStarted >= fixture.maximumLogicalCalls
      || evidence.inputBytes > fixture.maxInputBytesPerCall
      || (report.callsStarted === 0 && evidence.sourceAnswersPresent.length)
      || evidence.excludedMarkersPresent.length) {
      stop('Request guard rejected dispatch')
      save()
      throw new Error('Evaluation request guard rejected dispatch')
    }
    const request: any = { ...evidence, index: ++report.callsStarted, finish: null, usage: null }
    report.requests.push(request)
    save()
    console.info('[memoryhub-recall-eval] request', request.index)
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        assembler.push(chunk)
        if (chunk.type === 'finish') request.finish = chunk.reason.kind
        yield chunk
      }
    } catch {
      stop('Model stream failed; no automatic rerun')
      throw new Error('Evaluation stream failed')
    } finally {
      // Consumers may close the iterator immediately after its terminal finish.
      request.usage = assembler.usage ?? null
      if (!['stop', 'tool-calls'].includes(request.finish)) stop('Model stream did not finish normally')
      save()
    }
  })
  ctx.on('session/event', (session, event) => {
    if (session.header.id !== expectedSession) return
    const visible = visibleEvent(event)
    if (visible) { report.events.push(visible); save() }
    else if (event.type === 'user/message' && event.data.source?.kind === PACKAGE_SOURCE_KIND) {
      report.events.push({ type: event.type, seq: event.seq, data: { source: event.data.source,
        content: event.data.content.filter(block => block.type === 'text') } })
      save()
    }
  })

  const execute = async () => {
    const marker = join(config.directory, 'started.json')
    if (existsSync(marker)) return
    writeFileSync(marker, JSON.stringify({ maximumLogicalCalls: fixture.maximumLogicalCalls, live: !!config.live }), { flag: 'wx' })
    save()
    let timeout
    try {
      const dataset = await prepareDataset(config.directory, config.backendUrl)
      activeDataset = dataset
      report.dataset = { owner: dataset.owner, otherProjectId: dataset.other.id, targetId: dataset.targetId,
        rows: dataset.rows, preflightSearch: dataset.preflightSearch }
      report.beforeSnapshot = await dataset.snapshot()
      report.beforeSnapshotSha256 = sha256(JSON.stringify(report.beforeSnapshot))
      if (config.manualPackage) {
        if (packageCase.maximumLogicalCalls !== fixture.maximumLogicalCalls) throw new Error('Package call budget mismatch')
        binding = bindManualPackage(manualPlan, archiveText, dataset.owner, report.beforeSnapshot)
        report.manualPackage = binding.evidence
      }
      const fiber = ctx.plugin(MemoryTools, { projectId: dataset.owner.id, backendUrl: config.backendUrl })
      await fiber.await()
      let route
      if (config.live) route = ctx.agentDefaultModel.currentSelection()
      else {
        ctx.llm.registerAdapter(['memoryhub-eval-fixture'], new FixtureAdapter(binding))
        route = { provider: 'memoryhub-eval-fixture', model: 'fixture' }
      }
      if (!route?.provider || !route?.model) throw new Error('A configured model is required')
      report.route = { ...route }
      expectedSession = randomUUID()
      report.sessionId = expectedSession
      handle = await ctx.agents.create({ sessionId: expectedSession as any, meta: { cwd: dataset.owner.root_path },
        signal: abort.signal, agentOptions: { ...route, maxTokens: fixture.maxOutputTokensPerCall },
        setup: async agentCtx => {
          agentCtx.tools.restrict({ allow: ['memory_search', 'memory_read'] })
          await agentCtx.plugin(Native).await()
          agentCtx.systemPrompt.section({ name: 'memoryhub-recall-eval', order: 0, complete: true,
            interpolate: false, text: fixture.system })
          agentCtx.systemPrompt.suppressRuntimeContext()
        } })
      if (handle.agent.id !== expectedSession) throw new Error('Agent identity was not fresh')
      timeout = setTimeout(() => stop('Evaluation deadline reached'), fixture.deadlineMs)
      if (binding) handle.agent.inject(createUserMessage({ source: { kind: PACKAGE_SOURCE_KIND,
        packageSha256: sha256(binding.text) }, content: [{ type: 'text', text: binding.text }] }))
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: config.manualPackage ? packageCase.task : fixture.task }] }))
      await handle.agent.whenIdle()
      report.afterSnapshotSha256 = sha256(JSON.stringify(await dataset.snapshot()))
      Object.assign(report, config.manualPackage ? assessManualPackage(report) : assess(report))
      report.semanticAssessment = 'pending-review'
    } catch (error) {
      report.failure = { name: error.name, stage: report.callsStarted ? 'agent-turn' : 'preflight' }
    } finally {
      clearTimeout(timeout)
      if (handle) await handle.dispose()
      report.finishedAt = new Date().toISOString()
      report.state = report.failure || report.stopReason ? 'failed' : 'complete'
      save()
      console.info('[memoryhub-recall-eval] finished', report.state)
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
