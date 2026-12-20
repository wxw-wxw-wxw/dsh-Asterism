import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import { SessionMemoryClient } from '../plugins/memory-tools/src/client.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { sha256, visibleEvent } from './memory-recall.mjs'
import { eventSourceBatch } from '../plugins/memory-tools/src/event-source-batch.ts'
import { exactTurnRead, withTurnFollowup } from './event-recall-turn-followup.ts'
import { candidateTurnFollowup, withCandidateAnswerCue } from './event-recall-candidate-turn.ts'
import { deduplicateOriginals, readSourceRevision, visibleOriginals } from './event-recall-source-dedup.ts'
import { withReadProgress } from './event-recall-read-progress.ts'

export const name = 'asterism-event-recall-pair-eval'
export const inject = ['agents', 'llm', 'tools', 'agentDefaultModel', 'systemPrompt', 'workingDirectory']

const toolNames = ['memory_search', 'memory_read']
const recallValuePrompt = '回答用户的历史回查问题，把过去的记录和当前状态分开。如有可用的记忆工具，可以搜索并回读原文核实。先给出结论，再说明依据、验证范围和仍不确定的部分，按问题需要展开。引用历史事实时写明来源的 session_id 和 event_seq。现有证据不足以回答时，明确说明缺少什么依据。'
const recallStopGuidancePrompt = '按问题要求逐项核对证据，包括用户明确问到的验证范围和不同阶段的取值。定位到相关事件后，直接用原文或工具返回的续读位置补齐缺项。已核实的原文不重复读取。所有所问项都有足够原文后立即作答，并保留完整说明。需要继续搜索时，应能指出哪一项仍缺证据，以及将采用什么新线索。换词只得到同样的事件或空结果，又没有可追查的新线索时，回答已经核实的部分并说明缺失的证据。'
export const finalAnswerHint = '检索预算已用完。这一步只提交最终答复。依据已经返回的原始记录，给出能核实的事实和原文位置。证据只覆盖部分问题时，只回答已证实的部分并将 evidence_insufficient 设为 true。没有直接证据时将 evidence_insufficient 设为 true 并返回空的 claims。'
export const compactFinalAnswerHint = '检索已结束。直接输出一个短 JSON，只含 evidence_insufficient 和 claims，不加代码块、解释或检索过程。每项 claim 只写 fact、session_id、event_seq，只保留回答问题所需的一句事实。session_id 和 event_seq 从同一条原文复制。部分证据时保留已证实事实并设 evidence_insufficient=true；没有直接证据时设为 true 且 claims=[]。'
const evidenceKey = (session: string, seq: number) => `${session}/${seq}`
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s`“”"‘’]/g, '')

async function put(origin: string, path: string, data: object) {
  const result = await fetch(new URL(path, origin), { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  if (!result.ok) throw new Error(`fixture-http-${result.status}`)
  return result.json()
}

export function grade(arm, manifest, recallValue = false) {
  const calls = arm.events.filter(row => row.type === 'tool/call')
  const final = arm.events.filter(row => row.type === 'assistant/message').at(-1)?.data.message.content ?? []
  arm.answer = final.filter(block => block.type === 'text').map(block => block.text).join('')
  const span = arm.answer.match(/```(?:json)?\s*([\s\S]*?)\s*```/)?.[1] ?? arm.answer
  let answer
  try { answer = JSON.parse(span) } catch { answer = {} }
  const claims = Array.isArray(answer?.claims) ? answer.claims : []
  const gold = arm.case.expected.map(([event, seq, value]) => ({ event, session: manifest.events[event].session, seq, value }))
  const observed = new Set<string>()
  const visibleSources = new Set<string>()
  const searches = []
  const batchSizes = []
  const toolsByCallId = new Map(calls.map(call => [call.data.callId, call.data.name]))
  let firstEvidenceSeq: number | undefined
  for (const item of arm.events.filter(row => row.type === 'tool/result')) {
    const tool = toolsByCallId.get(item.data.message.toolCallId)
    if (tool !== 'memory_read' && !(recallValue && tool === 'memory_search')) continue
    for (const block of item.data.message.content) {
      let result
      try { result = JSON.parse(block.text) } catch { continue }
      if (tool === 'memory_search') {
        searches.push({ status: result.status, eventIds: (result.data?.events ?? []).map(event => event.event_id) })
        continue
      }
      if (result.status !== 'ok') continue
      const grouped = result.data?.format === 'visible_sources'
      const sources = grouped ? result.data.records : [result.data]
      if (grouped) batchSizes.push(sources.length)
      for (const source of sources) {
        if (source?.format !== 'visible_source') continue
        visibleSources.add(evidenceKey(source.session_id, source.event_seq))
        for (const fact of gold) {
          if (source.session_id === fact.session && source.event_seq === fact.seq && source.text.includes(fact.value)) {
            observed.add(evidenceKey(fact.session, fact.seq))
          }
        }
      }
      if (gold.length && observed.size === gold.length) firstEvidenceSeq ??= item.seq
    }
  }
  const facts = gold.map(fact => ({ ...fact, read: observed.has(evidenceKey(fact.session, fact.seq)),
    cited: claims.some(claim => claim?.session_id === fact.session && claim.event_seq === fact.seq
      && typeof claim.fact === 'string' && normalize(claim.fact).includes(normalize(fact.value))) }))
  const extraClaims = claims.filter(claim => !facts.some(fact => fact.session === claim?.session_id && fact.seq === claim?.event_seq
    && typeof claim.fact === 'string' && normalize(claim.fact).includes(normalize(fact.value))))
  const needsReview = extraClaims.filter(claim => visibleSources.has(evidenceKey(claim?.session_id, claim?.event_seq)))
  const unsupported = extraClaims.filter(claim => !visibleSources.has(evidenceKey(claim?.session_id, claim?.event_seq)))
  const normalEnd = arm.events.some(item => item.type === 'turn/end' && item.data.reason.kind === 'completed')
  const leaked = arm.forbidden.some(marker => JSON.stringify([arm.events, arm.answer]).includes(marker))
  const noAnswer = answer?.evidence_insufficient === true && Array.isArray(answer?.claims) && !claims.length
  const outcome = !normalEnd || arm.stopReason || leaked || unsupported.length ? 'FAIL' : recallValue ? 'REVIEW' : !gold.length
    ? (noAnswer ? 'PASS' : 'FAIL') : facts.every(fact => fact.read && fact.cited) ? (needsReview.length ? 'REVIEW' : 'PASS')
      : facts.some(fact => fact.read || fact.cited) ? 'PARTIAL' : 'FAIL'
  const metric = (key: string) => arm.requests.length && arm.requests.every(request => Number.isFinite(request.usage?.[key]))
    ? arm.requests.reduce((sum, request) => sum + request.usage[key], 0) : null
  return { outcome, facts, unsupported, needsReview, noAnswer, normalEnd, leaked, toolCalls: calls.length,
    toolCallsAfterEvidence: firstEvidenceSeq === undefined ? null : calls.filter(call => call.seq > firstEvidenceSeq).length,
    firstEvidenceRequest: arm.requests.find(request => gold.length && request.evidenceCount === gold.length)?.caseRequest ?? null,
    totalTokens: metric('totalTokens'), inputTokens: metric('inputTokens'), outputTokens: metric('outputTokens'),
    cacheReadTokens: metric('cacheReadTokens'), ...(recallValue && { searches, batchSizes, finalFinish: arm.requests.at(-1)?.finish }) }
}

export function finalAnswerPhase(agentCtx: Context, hint = finalAnswerHint) {
  let armed = false
  agentCtx.systemPrompt.context({ name: 'asterism-recall-final-answer', order: 310, required: true, interpolate: false,
    text: () => armed ? hint : '' })
  return () => {
    if (armed) return
    // The caller waits for the third tool batch to settle before restricting the next step.
    agentCtx.tools.restrict({ deny: toolNames })
    armed = true
  }
}

export function originalEvidenceInInput(messages, expected, manifest) {
  const hits = new Set<number>()
  for (const message of messages) {
    if (message.role !== 'tool' || message.isError) continue
    for (const block of message.content) {
      if (block.type !== 'text') continue
      let result
      try { result = JSON.parse(block.text) } catch { continue }
      const data = result?.data
      if (result?.status !== 'ok' || !['visible_source', 'visible_sources'].includes(data?.format)) continue
      for (const source of data.format === 'visible_sources' ? data.records : [data]) {
        if (source?.format !== 'visible_source' || typeof source.text !== 'string') continue
        expected.forEach(([event, seq, value], index) => {
          const archived = manifest.events[event]
          if (data.event_id === archived.id && data.project_id === manifest.libraries[archived.library]
            && source.session_id === archived.session && source.event_seq === seq && source.text.includes(value)) hits.add(index)
        })
      }
    }
  }
  return [...hits].sort((a, b) => a - b)
}

export function apply(ctx: Context, config: { directory: string, caseIds: string[], requestsPerArm?: number, fixtureSha256: string,
  callsAlreadyStarted: number, completedReport?: string, answerOnlyFinal?: boolean, eventSourceBatch?: boolean, compactFinal?: boolean,
  pairedFinal?: boolean, recallValue?: boolean, recallStopGuidance?: boolean, recallSourceBatch?: boolean, recallOtherTurns?: boolean,
  recallQueryFirst?: boolean, recallCandidateTurn?: boolean, recallCandidateAnswer?: boolean, recallSourceDedup?: boolean, recallReadProgress?: boolean,
  recallNativeBaseline?: boolean, recallSemanticSlots?: boolean,
  requiredRoute?: { provider: string, model: string },
  baseline?: { sha256: string, route: { provider: string, model: string } } }) {
  const reportPath = join(config.directory, 'report.json')
  const nativeEvidence = config.recallNativeBaseline || config.recallSemanticSlots
  const nativeBatch = nativeEvidence || config.recallQueryFirst || config.recallCandidateTurn || config.recallCandidateAnswer || config.recallSourceDedup || config.recallReadProgress
  const recallArms = config.recallSemanticSlots ? ['semantic-two', 'semantic-three']
    : config.recallNativeBaseline ? ['native-baseline']
    : config.recallReadProgress ? ['candidate-turn', 'read-progress'] : config.recallSourceDedup ? ['candidate-turn', 'source-dedup']
    : config.recallCandidateAnswer ? ['candidate-turn', 'answer-cue'] : config.recallCandidateTurn ? ['hint', 'candidate-turn']
    : config.recallQueryFirst ? ['hint', 'query-first']
    : config.recallOtherTurns ? ['batch', 'hint'] : config.recallSourceBatch ? ['open', 'batch']
    : config.recallStopGuidance ? ['open', 'guided'] : ['closed', 'open']
  const armNames = config.recallValue ? recallArms : config.pairedFinal ? ['standard', 'compact']
    : config.answerOnlyFinal ? ['hybrid'] : ['literal', 'hybrid']
  const manifestPath = name => join(config.directory,
    !config.recallSemanticSlots && (config.pairedFinal || config.recallValue) ? 'hybrid' : name, 'manifest.json')
  const arms = Object.fromEntries(armNames.map(name => [name,
    JSON.parse(readFileSync(manifestPath(name), 'utf8'))]))
  if (Object.values(arms).some(manifest => manifest.fixture_sha256 !== config.fixtureSha256)) throw new Error('fixture-drift')
  const semanticPolicies = config.recallSemanticSlots ? Object.fromEntries(armNames.map(name => [name, arms[name].semantic_policy])) : undefined
  if (semanticPolicies && (semanticPolicies['semantic-two']?.empty_lexical_slots !== 2
    || semanticPolicies['semantic-three']?.empty_lexical_slots !== 3
    || semanticPolicies['semantic-two'].max_distance !== semanticPolicies['semantic-three'].max_distance
    || !Number.isFinite(semanticPolicies['semantic-two'].max_distance))) throw new Error('semantic-policy-drift')
  const requestsPerArm = config.requestsPerArm
  const limit = requestsPerArm === undefined ? null : config.caseIds.length * requestsPerArm * armNames.length - config.callsAlreadyStarted
  const previousRows = config.completedReport ? JSON.parse(readFileSync(config.completedReport, 'utf8')).rows
    .filter(row => row.requests.some(request => request.finish !== 'error' || request.usage !== null)) : []
  const done = new Set(previousRows.map(row => `${row.case.id}/${row.arm}`))
  const report: any = { state: 'running', fixtureSha256: config.fixtureSha256, limit, callsStarted: 0,
    callsBeforeRetry: config.callsAlreadyStarted, answerOnlyFinal: config.answerOnlyFinal === true,
    eventSourceBatch: config.eventSourceBatch === true, compactFinal: config.compactFinal === true,
    caseIds: config.caseIds, pairedFinal: config.pairedFinal === true, recallValue: config.recallValue === true,
    recallStopGuidance: config.recallStopGuidance === true, recallSourceBatch: config.recallSourceBatch === true,
    recallOtherTurns: config.recallOtherTurns === true, recallQueryFirst: config.recallQueryFirst === true,
    recallCandidateTurn: config.recallCandidateTurn === true, recallCandidateAnswer: config.recallCandidateAnswer === true,
    recallSourceDedup: config.recallSourceDedup === true, recallReadProgress: config.recallReadProgress === true,
    recallNativeBaseline: config.recallNativeBaseline === true, recallSemanticSlots: config.recallSemanticSlots === true,
    semanticPolicies, baseline: config.baseline,
    blockedAuxiliaryCalls: 0, rows: previousRows, resumedRows: previousRows.length, failure: null }
  // The checked writer compares keys as well as values. Only persist JSON-representable trace data.
  const save = () => atomicJson(reportPath, JSON.parse(JSON.stringify(report)))
  let active, handle, armFinalAnswer: (() => void) | undefined
  const dedupStates = new WeakMap<object, { before: Map<string, any>, verified: Map<string, any>, visible: Set<string> }>()
  const readProgressInputs = new WeakMap<object, readonly unknown[]>()
  const sourceRevision = async (owner, exec) => {
    const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(1200)])
    try {
      const manifest = arms[owner.arm]
      return await readSourceRevision(manifest.origin, owner.sessionId, exec.arguments.event_id, manifest.libraries[owner.case.library], signal)
    } catch { exec.signal.throwIfAborted(); return null }
  }
  if (config.recallOtherTurns || nativeBatch) ctx.on('tools/pre-execute', (exec, next) => {
    const scope = active?.case.turn_scope
    if (!scope || exec.agent?.session.id !== active.sessionId || exactTurnRead(scope, exec.name, exec.arguments)) return next()
    active.turnScopeDenials++
    return { kind: 'deny', reason: 'This case permits only the explicitly selected original turn.' }
  }, { prepend: true })
  if (config.recallSourceDedup) ctx.on('tools/pre-execute', async (exec, next) => {
    const owner = active
    const state = owner && dedupStates.get(owner)
    if (state && exec.agent?.session.id === owner.sessionId && exec.name === 'memory_read' && !exec.parent && exec.arguments.mode !== 'summary') {
      state.before.set(exec.callId, await sourceRevision(owner, exec))
    }
    return next()
  })
  if (config.eventSourceBatch || config.recallSourceBatch || config.recallOtherTurns || nativeBatch) {
    // The latest comparison uses the shipped default in both arms. Earlier experiments retain their original controls.
    const reader = nativeBatch ? undefined
      : new SessionMemoryClient(() => active && arms[active.arm].origin, agent => ctx.workingDirectory.get(agent.session))
    if (reader) ctx.effect(() => () => reader.stop())
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const accepted = await next()
      const owner = active
      if (!owner || !owner.sourceBatch || !exec.agent || exec.agent.session.id !== owner.sessionId || exec.name !== 'memory_read' || exec.parent
        || result.isError || accepted.kind !== 'accept' || accepted.content || 'value' in accepted) return accepted
      let batch = result.value
      if (reader) {
        const agent = exec.agent
        const elapsed = AbortSignal.timeout(4000)
        try {
          batch = await eventSourceBatch(exec.arguments, batch, (cursor, signal) => {
            owner.batchContinuationCalls++
            return reader.call('read', cursor, agent, signal)
          }, AbortSignal.any([exec.signal, elapsed]))
        } catch (error) {
          exec.signal.throwIfAborted()
          if (elapsed.aborted) return accepted
          throw error
        }
      }
      if (active !== owner) return accepted
      const eventId = exec.arguments.event_id
      const candidateMode = ['candidate-turn', 'answer-cue', 'source-dedup', 'read-progress'].includes(owner.arm)
      if (candidateMode) {
        const sources = batch.data?.format === 'visible_sources' ? batch.data.records : [batch.data]
        for (const source of sources) if (source?.format === 'visible_source' && source.text_offset === 0
          && Array.from(source.text).length === source.total_chars) owner.readPositions.add(`${source.session_id}/${source.event_seq}`)
      }
      if ((candidateMode || ['hint', 'query-first'].includes(owner.arm)) && !owner.hintedEventIds.includes(eventId)) {
        const hinted = withTurnFollowup(batch, eventId, Boolean(owner.case.turn_scope), owner.arm === 'query-first')
        if (hinted !== batch) {
          owner.hintedEventIds.push(eventId)
          if (candidateMode) {
            try {
              batch = await candidateTurnFollowup(hinted, exec.arguments, { origin: arms[owner.arm].origin,
                sessionId: owner.sessionId, workspace: arms[owner.arm].workspace, readPositions: [...owner.readPositions],
                signal: AbortSignal.any([exec.signal, AbortSignal.timeout(3500)]) })
                ?? { status: 'scope_denied', data: null, truncated: false }
            } catch {
              exec.signal.throwIfAborted()
              batch = { status: 'unavailable', data: null, truncated: false }
            }
            if (active !== owner) return { ...accepted, value: { status: 'scope_denied', data: null, truncated: false } }
            owner.offeredCandidates.push(...(batch.data?.event_followup?.candidates ?? []))
          } else batch = hinted
        }
      }
      if (owner.arm === 'answer-cue' && !owner.case.turn_scope) {
        const key = `${eventId}/${exec.arguments.session_id}/${exec.arguments.end_seq}`
        if (!owner.answerCueTurns.includes(key)) {
          const cued = withCandidateAnswerCue(batch, exec.arguments, owner.offeredCandidates)
          if (cued !== batch) owner.answerCueTurns.push(key)
          batch = cued
        }
      }
      const state = dedupStates.get(owner)
      const before = state?.before.get(exec.callId)
      state?.before.delete(exec.callId)
      if (before?.revision && batch.status === 'ok' && ['visible_source', 'visible_sources'].includes(batch.data?.format)) {
        const after = await sourceRevision(owner, exec)
        if (active !== owner || after?.missing || after?.revision && after.revision !== before.revision) {
          return { ...accepted, value: { status: 'state_changed', data: null, truncated: false } }
        }
        if (after?.revision === before.revision && batch.data.project_id === before.projectId && batch.data.event_id === before.eventId) {
          state?.verified.set(exec.callId, before)
          const compact = deduplicateOriginals(batch, before, state!.visible)
          if (compact.records) owner.deduplicatedReads.push({ callId: exec.callId, records: compact.records,
            characters: compact.characters, savedBytes: compact.savedBytes })
          batch = compact.value
        }
      }
      if (owner.arm === 'read-progress') batch = withReadProgress(batch, readProgressInputs.get(owner) ?? [])
      if (batch === result.value) return accepted
      return { ...accepted, value: JSON.parse(JSON.stringify(batch)) }
    })
  }
  ctx.on('session/event', (session, event) => {
    if (session.id !== active?.sessionId) return
    const visible = visibleEvent(event)
    if (visible) active.events.push(visible)
    if (armFinalAnswer && requestsPerArm !== undefined && event.type === 'step/end' && active.requests.length === requestsPerArm - 1
      && active.requests.at(-1).finish === 'tool-calls') armFinalAnswer?.()
  })
  ctx.on('agent/error', ({ agent, error }) => {
    if (agent?.session.id !== active?.sessionId) return
    const code = typeof error?.code === 'string' && /^[\w-]{1,60}$/.test(error.code) ? error.code : undefined
    active.error = { name: error?.name ?? 'Error', code }
  })
  ctx.on('llm/stream', async function* (options, next) {
    if (!active || active.sessionId !== options.sessionId || options.purpose !== undefined) {
      report.blockedAuxiliaryCalls++
      throw new Error('evaluation-auxiliary-blocked')
    }
    if (requestsPerArm !== undefined && limit !== null && (active.requests.length >= requestsPerArm || report.callsStarted >= limit)) {
      active.stopReason = 'model-call-limit'
      throw new Error('evaluation-model-call-limit')
    }
    const input = JSON.stringify({ system: options.system, messages: options.messages, tools: options.tools })
    const tools = (options.tools ?? []).map(tool => tool.name)
    const caseRequest = active.requests.length + 1
    const finalOnly = config.answerOnlyFinal === true && caseRequest === requestsPerArm
    const evidenceCount = active.case.expected.filter(([, , value]) => input.includes(value)).length
    if (tools.some(name => !active.allowedTools.includes(name))
      || config.recallValue && caseRequest === 1 && tools.length !== active.allowedTools.length
      || !config.recallValue && Buffer.byteLength(input) > 64000
      || config.answerOnlyFinal && (input.includes(active.answerHint) !== finalOnly || finalOnly && tools.length !== 0)
      || (!active.requests.length && evidenceCount) || active.forbidden.some(marker => input.includes(marker))) {
      active.stopReason = 'dispatch-guard'
      throw new Error('evaluation-dispatch-blocked')
    }
    const dedup = dedupStates.get(active)
    if (dedup) dedup.visible = visibleOriginals(options.messages, dedup.verified)
    if (active.arm === 'read-progress') readProgressInputs.set(active, options.messages)
    const row = { number: ++report.callsStarted, caseRequest, tools, evidenceCount, finalOnly,
      ...(config.recallValue && { effectiveMaxTokens: options.maxTokens, requestBytes: Buffer.byteLength(input) }),
      ...(nativeEvidence && { originalEvidence: originalEvidenceInInput(options.messages, active.case.expected, arms[active.arm]) }),
      inputSha256: sha256(input), usage: null, finish: null }
    active.requests.push(row)
    save()
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        assembler.push(chunk)
        if (chunk.type === 'finish') row.finish = chunk.reason.kind
        yield chunk
      }
    } finally {
      row.usage = assembler.usage ?? null
      save()
    }
  })

  async function execute() {
    writeFileSync(join(config.directory, 'started.json'), JSON.stringify({ limit }), { flag: 'wx' })
    try {
      ctx.provide('memoryhubLibraryBackend', () => active && arms[active.arm].origin)
      await ctx.plugin(MemoryTools, { sessionLibraries: true, ...(nativeBatch ? {} : { eventSourceBatch: false }) }).await()
      const route = ctx.agentDefaultModel.currentSelection()
      if (!route?.provider || !route.model) throw new Error('no-configured-model')
      report.route = { provider: route.provider, model: route.model }
      const requiredRoute = config.requiredRoute ?? config.baseline?.route
      if (requiredRoute && (route.provider !== requiredRoute.provider || route.model !== requiredRoute.model)) {
        throw new Error('baseline-model-mismatch')
      }
      for (const [position, caseId] of config.caseIds.entries()) {
        for (const arm of position % 2 === 0 ? armNames : armNames.toReversed()) {
          if (done.has(`${caseId}/${arm}`)) continue
          const manifest = arms[arm], item = manifest.cases[caseId]
          const sessionId = SessionId(randomUUID()), rpcId = randomUUID()
          const forbidden = Object.values<any>(manifest.events).filter(event => event.library !== item.library || event.status !== 'active')
            .flatMap(event => [event.id, event.session, ...Object.values<string>(event.records).flatMap(text => text.match(/EVAL_EXCLUDED_\w+/g) ?? [])])
          const answerHint = config.compactFinal || arm === 'compact' ? compactFinalAnswerHint : finalAnswerHint
          const allowedTools = arm === 'closed' ? [] : toolNames
          active = { arm, case: item, sessionId, forbidden, allowedTools, requests: [], events: [], stopReason: null,
            sourceBatch: config.eventSourceBatch || nativeEvidence || ['batch', 'hint', 'query-first', 'candidate-turn', 'answer-cue', 'source-dedup', 'read-progress'].includes(arm), batchContinuationCalls: 0,
            hintedEventIds: [], offeredCandidates: [], answerCueTurns: [], deduplicatedReads: [], turnScopeDenials: 0, readPositions: new Set<string>(),
            answerHint: config.answerOnlyFinal ? answerHint : undefined }
          if (arm === 'source-dedup') dedupStates.set(active, { before: new Map(), verified: new Map(), visible: new Set() })
          report.rows.push(active)
          await put(manifest.origin, `/session-library-bindings/${sessionId}`,
            { workspace_root: manifest.workspace, library_id: manifest.libraries[item.library] })
          // Use a fixed project intent so each arm measures the same retrieval and answer path.
          await put(manifest.origin, `/session-library-bindings/${sessionId}/intents/${rpcId}`, { intent: 'project' })
          handle = await ctx.agents.create({ sessionId, meta: { cwd: manifest.workspace }, agentOptions: route,
            setup: async agentCtx => {
              agentCtx.tools.restrict({ allow: allowedTools })
              await agentCtx.plugin(NativeExecutor).await()
              agentCtx.systemPrompt.section({ name: 'asterism-recall-pair', order: 0, complete: true, interpolate: false,
                text: config.recallValue ? [recallValuePrompt, ...(arm === 'guided' ? [recallStopGuidancePrompt] : [])].join('\n')
                  : '只从当前获授权的工程旧记录回查。先用工具查找，再从原始轮次核实每条事实。将历史与当前代码分开。请返回 JSON 对象，含 evidence_insufficient（布尔值）及 claims 数组。每项写 fact、session_id 和数字 event_seq。仅陈述用户问到的事实；无直接证据时说明不足，claims 为空。' })
              agentCtx.systemPrompt.suppressRuntimeContext()
              if (config.answerOnlyFinal) armFinalAnswer = finalAnswerPhase(agentCtx, answerHint)
            } })
          const started = performance.now()
          const timer = setTimeout(() => {
            active.stopReason = 'timeout'
            handle.agent.cancel({ kind: 'hook', reason: 'Evaluation deadline' })
          }, 65000)
          try {
            handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: item.question }] }))
            await handle.agent.whenIdle()
          } finally { clearTimeout(timer) }
          active.elapsedMs = Math.round(performance.now() - started)
          active.grade = grade(active, manifest, config.recallValue)
          const providerFailure = active.error && !active.stopReason
          await handle.dispose()
          handle = undefined
          armFinalAnswer = undefined
          console.info('[asterism-event-recall]', caseId, arm, active.grade.outcome, active.requests.length)
          active = undefined
          save()
          if (providerFailure) throw new Error('provider-or-agent-error')
        }
      }
      report.state = 'complete'
    } catch (error) {
      report.state = 'failed'
      report.failure = ['no-configured-model', 'provider-or-agent-error', 'baseline-model-mismatch'].includes(error.message) ? error.message : error.name
      if (typeof error.code === 'string' && /^[\w-]{1,60}$/.test(error.code)) report.failureCode = error.code
    } finally {
      if (handle) await handle.dispose()
      save()
      writeFileSync(join(config.directory, 'finished'), '', { flag: 'wx' })
      console.info('[asterism-event-recall]', report.state)
    }
  }
  const timer = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute'))) return
    clearInterval(timer)
    void execute()
  }, 100)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
