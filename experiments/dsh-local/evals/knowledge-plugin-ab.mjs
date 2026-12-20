import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { knowledgePromptPrefix, knowledgeReferenceLabel } from '../plugins/prompt-library-id.mjs'
import { knowledgeSourceScopes } from '../plugins/memory-tools/src/knowledge-source-scope.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { patchKnowledgeToolScope } from '../native-patches/request-pause.mjs'
import { purpose as finalizationPurpose } from './knowledge-final-reply-retry.mjs'
import { deduplicateSentenceSearches, isPurePageNavigation, matchesExcerpt, omitCoveredSentenceExcerpts, projectSentenceResult,
  verifySentenceResults } from './knowledge-sentence-excerpts.mjs'
import { cueAfterEmptySearches, emptyReplyCue, independentEmptyReplyPlan, independentEmptyReplySuite, transferEmptyReplySuite,
  verifyNaturalEmptyReplyStep, verifyProductionEmptyReplyContext, verifyTransferEmptyReplyResult } from './knowledge-empty-answer-cue.mjs'
import { projectSingleTermEvidence, singleTermEvidenceCue, singleTermEvidencePlan, singleTermEvidenceSuite } from './knowledge-single-term-evidence.mjs'
import { nativeSourceArgs, nativeSourceWindows, withNativeSourceCheck } from './knowledge-native-source-check.mjs'
import { gapCases, gapSearch, sourceClues } from './knowledge-source-gap.mjs'

export const name = 'asterism-knowledge-plugin-ab-observer'
export const inject = ['llm', 'tools']
const modelLimit = 4, toolLimit = 6
const naturalEmptyModelLimit = 3
const currentHoldoutMode = '--compare-current-holdout'
const overallKnowledgeMode = '--compare-knowledge-overall'
const nativeSourceMode = '--compare-knowledge-native-source'
const gapMode = '--compare-knowledge-source-gap'
const coverageMode = '--compare-knowledge-technical-coverage'
const syntaxMode = '--compare-knowledge-postgres-syntax'
const coverageIds = ['f-p02', 'f-x01', 'f-x02', 'f-x03', 'f-p07', 'f-i05', 'f-i09', 'f-x05', 'f-p13', 'f-x06']
const nativeSourceTreatmentMode = '--repeat-knowledge-native-source-arm'
const nativeSourceTechnical = ['f-p12', 'f-x08', 'f-p02', 'f-x01', 'f-x02', 'f-p08', 'f-x04', 'f-i10']
const nativeSourceSynthetic = ['backup-offsite', 'club-photo', 'unknown-club-count']
const overallDevelopmentIds = ['f-p02', 'f-p07', 'f-p10', 'f-g03', 'f-g06', 'f-g10',
  'f-i02', 'f-i06', 'f-i10', 'f-x01', 'f-x02', 'f-x06']
const syntheticNotesSuite = 'asterism-knowledge-personal-notes-v1'
const tunedKnowledgeMode = '--validate-tuned-knowledge'
const definitionHintMode = '--compare-definition-hint'
const exactDefinitionMode = '--compare-exact-definition'
const exactDefinitionTransferMode = '--compare-exact-definition-transfer'
const shortMethodGuardMode = '--compare-short-method-guard'
const priorDefinitionSha256 = '5c50f0751a993e69da500f21c5b0ec0cbac6ee05d8b032fe13b4431c6d18f604'
const tunedKnowledgeIds = ['f-p12', 'f-g11', 'f-i12', 'f-x08', 'f-x07', 'f-x09']
export const definitionHintIds = ['f-p12', 'f-g11', 'f-g12', 'f-g13', 'f-i13', 'f-x08']
const exactDefinitionTransferIds = ['f-g02', 'f-g06', 'f-g07', 'f-g09', 'f-g10']
const tunedBackgroundCase = { id: 'knowledge-model-background', split: 'holdout', claims: [],
  question: 'JavaScript 的 Map 按什么顺序遍历键？先检查这批资料。资料找不到时，可以按你的知识回答。',
  queries: ['JavaScript Map insertion order'] }
const native = ['glob', 'grep', 'read']
const expectedRoute = ['deepseek-account', 'deepseek-flash']
const excerptMode = '--validate-sentence-excerpts'
const excerptDedupMode = '--validate-sentence-excerpt-dedup'
const excerptHoldoutMode = '--validate-heldout-sentence-excerpts'
const excerptCoverageMode = '--validate-sentence-excerpt-coverage'
const excerptNavigationMode = '--validate-sentence-excerpt-navigation'
const keywordNavigationMode = '--validate-keyword-navigation'
const emptyReplyMode = '--validate-empty-knowledge-reply'
const productionEmptyReplyMode = '--validate-production-empty-knowledge-reply'
const naturalEmptyReplyMode = '--compare-natural-empty-knowledge-reply'
const singleTermEvidenceMode = '--validate-single-term-evidence-cue'
const excerptHoldoutIds = ['f-p11', 'f-p12', 'f-p13', 'f-g11', 'f-i11', 'f-i13', 'f-x07', 'f-x09']
const budgetCases = ['p02-read-committed', 'p03-merge-version', 'x01-request-lifetime', 'n01-deployment-value']
const releaseCases = ['p02-read-committed', 'p03-merge-version']
const formalHoldoutIds = ['f-p11', 'f-p12', 'f-p13', 'f-g11', 'f-g12', 'f-g13', 'f-i11', 'f-i12', 'f-i13', 'f-x07', 'f-x08', 'f-x09']
const combinedCases = ['f-p07', 'f-g05', 'f-x01', 'f-x06']
const combinedValidationIds = ['f-p03', 'f-p08', 'f-g03', 'f-g10', 'f-i05', 'f-i10', 'f-x02', 'f-x03']
const keywordRankingIds = ['f-p03', 'f-x02', 'f-i10', 'f-x03']
const referenceTrial = { id: 'native-reference-recovery', split: 'development', referenceKeyword: 'Harbor Meridian',
  question: '所选目录条目的已确认超时是多少？请说明它使用哪个参考编号。', queries: [], claims: [] }
const referenceTrialDocuments = [
  ['native-finalization-directory.txt', 'Harbor Meridian has reference VP-731.'],
  ['native-finalization-detail.txt', 'Reference VP-731 specifies a timeout of 37 seconds.'],
]
export const queryHintCases = ['f-p07', 'f-p10', 'f-g05', 'f-g09', 'f-i02', 'f-i07', 'f-x01', 'f-x06']
const originalQueryHint = 'First search with one distinctive term or a few space-separated terms in the question language.'
export const documentationQueryHint = 'Search these English-language documents with one distinctive English term or a few space-separated terms. '
  + 'Copy technical API names, commands, configuration keys, and code identifiers verbatim. '
  + 'When the user specifies a version, include a product and version clue or a known versioned document filename. '
  + 'For multiple requested versions, look for distinct evidence for each version.'
const originalNamedApiHint = 'For a named API, method, or type such as sync.Pool or PureJSON, search its exact name alone first without explanatory words.'
export const definitionQueryHint = 'For a named API, search its exact name alone first. Prefer the established Go package-qualified form (pkg.Type or pkg.Type.Method) when the package is clear. '
  + 'For the grammar or supported clauses of a named PostgreSQL statement, search the command name with Synopsis in each requested document edition.'
export const finalReplyHint = 'This request is now ready for its final response. No tools are available. '
  + 'Write plain user-facing text in the user’s language. If the requested release is missing, state that directly. '
  + 'If only the passage is missing, state that the retrieved material does not establish the answer. Cite available direct evidence. '
  + 'Never emit tool-call syntax or say a tool ran unless the returned results show it.'
const instruction = '请依据这批资料回答，给出可以回查的出处。资料没有给出的信息请明确说明。'
const prompt = item => `${item.question}\n\n${instruction}`
const text = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const saveJson = (path, value) => atomicJson(path, JSON.parse(JSON.stringify(value)))
const accountQuota = row => row.failure?.code === 'ACCOUNT_QUOTA' && row.failure?.status === 402

export function releaseValidationCases(manifest) {
  const cases = releaseCases.map(id => manifest.cases.find(item => item.id === id))
  assert.ok(cases.every(item => item && item.split !== 'holdout'))
  const [single, comparison] = cases
  return [{ ...single, question: `请查 PostgreSQL 17 文档。${single.question}` }, comparison,
    { id: 'missing-postgresql-18', type: '缺失版本',
    question: '请只查 PostgreSQL 18 文档。这个版本支持 MERGE ... RETURNING 吗？如果资料缺少 18 版，请明确说明。',
    queries: ['MERGE RETURNING'], claims: [] }]
}

export const compatibilityCase = {
  id: 'gin-body-runtime-version', type: '运行条件',
  question: '我的服务运行在 Go 1.20。只看 Gin 指南，如果同一个 JSON 请求正文需要绑定两次，应使用哪个 Gin 方法？请给可回查的原文依据。',
  queries: ['ShouldBindBodyWith stores body'],
  claims: [{ file: 'gin-1.11-guide.md', line: 2143, anchor: 'c.ShouldBindBodyWith` stores body into the context before binding' }],
}

export function releaseLabelsForFixture(file) {
  const label = /^(postgresql|go|gin)-(\d+(?:\.\d+){0,2})-[a-z-]+\.md$/.exec(file)
  assert.ok(label, `Missing trusted version label for the public fixture ${file}`)
  return { source_product: label[1], source_release: label[2] }
}

export function formalHoldoutCases(manifest) {
  assert.equal(manifest.suite, 'asterism-rag-formal-v1')
  assert.deepEqual(manifest.counts, { development: 36, holdout: 12 })
  const cases = manifest.cases.filter(item => item.split === 'holdout')
  assert.deepEqual(cases.map(item => item.id), formalHoldoutIds)
  assert.equal(cases.filter(item => item.claims.length > 0).length, 9)
  assert.equal(cases.reduce((total, item) => total + item.claims.length, 0), 16)
  return cases
}

export function overallKnowledgeCases(manifest) {
  if (manifest.suite === syntheticNotesSuite) {
    assert.deepEqual(manifest.counts, { synthetic: 12 })
    assert.equal(manifest.cases.length, 12)
    assert.equal(new Set(manifest.cases.map(item => item.id)).size, 12)
    assert.ok(manifest.cases.every(item => item.split === 'synthetic'))
    assert.equal(manifest.cases.filter(item => item.claims.length > 0).length, 8)
    return manifest.cases
  }
  const holdout = formalHoldoutCases(manifest)
  const development = overallDevelopmentIds.map(id => manifest.cases.find(item => item.id === id))
  assert.ok(development.every(item => item?.split === 'development'))
  assert.equal(development.filter(item => item.claims.length > 0).length, 8)
  return [...holdout, ...development]
}

export function exactDefinitionTransferCases(manifest) {
  assert.equal(manifest.suite, 'asterism-rag-formal-v1')
  assert.deepEqual(manifest.counts, { development: 36, holdout: 12 })
  const cases = manifest.cases.filter(item => exactDefinitionTransferIds.includes(item.id))
  assert.deepEqual(cases.map(item => item.id), exactDefinitionTransferIds)
  assert.ok(cases.every(item => item.split === 'development' && !definitionHintIds.includes(item.id)))
  assert.deepEqual(cases.map(item => item.claims.length), [1, 1, 1, 2, 0])
  return cases
}

export function completedHoldoutPairs(previous, manifestSha256, cases) {
  assert.equal(previous.comparison.B, 'current-knowledge-defaults')
  assert.equal(previous.comparison.manifestSha256, manifestSha256)
  assert.deepEqual(previous.model, expectedRoute)
  assert.deepEqual(previous.manifest.cases, cases)
  const rows = previous.results
  assert.equal(new Set(rows.map(row => `${row.id}/${row.arm}`)).size, rows.length)
  assert.ok(rows.every(row => cases.some(item => item.id === row.id) && ['A', 'B'].includes(row.arm)))
  return cases.flatMap(({ id }) => {
    const pair = rows.filter(row => row.id === id)
    return pair.length === 2 && pair.every(row => !accountQuota(row)) ? pair : []
  })
}

export function combinedValidationCases(manifest) {
  assert.equal(manifest.suite, 'asterism-rag-formal-v1')
  assert.deepEqual(manifest.counts, { development: 36, holdout: 12 })
  const cases = combinedValidationIds.map(id => manifest.cases.find(item => item.id === id))
  assert.ok(cases.every(item => item?.split === 'development'))
  assert.equal(cases.filter(item => item.claims.length > 0).length, 6)
  assert.equal(cases.reduce((sum, item) => sum + item.claims.length, 0), 9)
  return cases
}

export function keywordRankingCases(manifest) {
  const development = combinedValidationCases(manifest)
  const cases = keywordRankingIds.map(id => development.find(item => item.id === id))
  assert.deepEqual(cases.map(item => item.claims.length), [1, 2, 0, 2])
  return cases
}

export function withDocumentationQueryHint(options) {
  if (!options.tools?.some(tool => tool.name === 'knowledge_search')) return options
  const tools = options.tools.map(tool => {
    if (tool.name !== 'knowledge_search') return tool
    assert.equal(tool.description.split(originalQueryHint).length, 2, 'Expected one current Knowledge query hint')
    return { ...tool, description: tool.description.replace(originalQueryHint, documentationQueryHint) }
  })
  return markAgentLoopRequest({ ...options, tools })
}

export function withDefinitionQueryHint(options) {
  if (!options.tools?.some(tool => tool.name === 'knowledge_search')) return options
  const tools = options.tools.map(tool => {
    if (tool.name !== 'knowledge_search') return tool
    assert.equal(tool.description.split(originalNamedApiHint).length, 2, 'Expected one current Knowledge API hint')
    return { ...tool, description: tool.description.replace(originalNamedApiHint, definitionQueryHint) }
  })
  return markAgentLoopRequest({ ...options, tools })
}

export function withFinalReplyHint(options) {
  if (options.tools?.length || !options.messages.some(message => message.role === 'tool')) return options
  return markAgentLoopRequest({ ...options, system: [options.system, finalReplyHint].filter(Boolean).join('\n\n') })
}

export function nativeTargetAllowed(workspace, name, args) {
  const path = name === 'read' ? args.file_path : args.path ?? '.'
  if (typeof path !== 'string') return false
  const location = relative(workspace, resolve(workspace, path))
  if (location === '..' || location.startsWith('..' + sep) || isAbsolute(location) || /[:\0]/.test(location)) return false
  const filters = [name === 'glob' ? args.pattern : undefined, args.include].filter(value => value !== undefined)
  return filters.every(filter => typeof filter === 'string' && !filter.includes('..') && !/^[\\/]|:/.test(filter))
}

/** Observe the actual native Agent loop. Unsafe or out-of-scope calls never reach tool dispatch. */
export function apply(ctx, { directory, workspace, arm, knowledge = arm === 'B', queryHint = false, finishHint = false, plans,
  definitionHint,
  replayFinalization = false, offlineExcerpts = false, appendExcerpts = arm === 'B', omitNavigation = false, compareEmptyReplies = false,
  productionEmptyReply = false, naturalEmptyReply = false, compareSingleTermCue = false, currentHoldout = false,
  nativeSourceFiles, nativeSourceCheck = false }) {
  const rows = Object.fromEntries(plans.map(plan => [plan.sessionId, { id: plan.id, steps: [], results: [], answer: '' }]))
  const bySession = new Map(plans.map(plan => [plan.sessionId, plan]))
  const excerptResults = new Map(plans.filter(plan => plan.excerptSearches).map(plan => [plan.sessionId, new Map()]))
  let navigationIds
  const save = () => saveJson(join(directory, `observed-${arm}.json`), rows)
  if (nativeSourceFiles) ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const row = rows[exec.agent?.session.id]
    const plan = bySession.get(exec.agent?.session.id)
    if (!row || exec.name !== 'knowledge_search' || typeof exec.arguments.query !== 'string'
      || result.isError || decision.kind !== 'accept' || decision.content || 'value' in decision) return decision
    const chosen = nativeSourceArgs(exec.arguments, plan.prompt, nativeSourceFiles)
    if (chosen === undefined) return decision
    if (!['ok', 'empty'].includes(result.value?.status)) return decision
    const earlier = row.steps.at(-1)?.receivedResults.some(id => row.results.some(previous => previous.id === id
      && !previous.error && ['ok', 'empty'].includes(JSON.parse(previous.text).status)))
    if (!chosen || !earlier || row.nativeCheck) return { ...decision, value: { status: 'invalid_arguments',
      data: { matches: [], note: 'Use an allowed file and literal only after receiving a first search result.' } } }
    try {
      const windows = await nativeSourceWindows(ctx, workspace, chosen, exec)
      row.nativeCheck = { ...chosen, windows: windows.length }
      return { ...decision, value: { status: windows.length ? 'ok' : 'empty', data: { matches: [], native_matches: windows } } }
    } catch (error) {
      exec.signal.throwIfAborted()
      row.nativeCheck = { ...chosen, windows: 0, error: error.message }
      return { ...decision, value: { status: 'unavailable', data: { matches: [] } } }
    }
  })
  if (!knowledge) ctx.on('agent/created', ({ agent }) => {
    if (bySession.has(agent.session.id)) agent.ctx.tools.restrict({ allow: native })
  })
  if (!knowledge) ctx.on('tools/pre-execute', (call, next) => {
    const row = rows[call.agent?.session.id]
    const root = bySession.get(call.agent?.session.id)?.candidateWorkspace ?? workspace
    if (!row || nativeTargetAllowed(root, call.name, call.arguments)) return next()
    row.pathDenials = (row.pathDenials ?? 0) + 1
    save()
    return { kind: 'deny', reason: 'Use a path relative to the frozen documentation workspace.' }
  }, { prepend: true })
  if (excerptResults.size) ctx.on('tools/post-execute', async (exec, result, next) => {
    const accepted = await next()
    const sessionId = exec.agent?.session.id
    const evidence = excerptResults.get(sessionId)
    if (!evidence || exec.name !== 'knowledge_search') return accepted
    exec.signal.throwIfAborted()
    const searches = bySession.get(sessionId).excerptSearches
    const calls = rows[sessionId].steps.flatMap(step => step.calls)
    const index = calls.findIndex(call => call.id === exec.rootCallId)
    assert.ok(index >= 0 && !evidence.has(exec.rootCallId))
    assert.deepEqual(exec.arguments, searches[index].args)
    assert.ok(accepted.kind === 'accept' && !accepted.content && !('value' in accepted) && !result.isError)
    assert.ok(result.content.length === 1 && result.content[0].type === 'text')
    let search = searches[index]
    if (omitNavigation && search.additional.length) {
      // The runner verifies complete cited chunks and writes this report before queuing a turn.
      navigationIds ??= new Set(JSON.parse(readFileSync(join(directory, 'report.json'))).navigationSources.map(hit => hit.citation_id))
      search = { ...search, additional: search.additional.filter(hit => !navigationIds.has(hit.citation_id)) }
    }
    const original = result.content[0].text
    const projection = compareSingleTermCue ? projectSingleTermEvidence(original, search, arm === 'B')
      : search.expectedPassage === undefined ? projectSentenceResult(original, search, appendExcerpts)
        : verifyTransferEmptyReplyResult(original, search)
    const outgoing = compareEmptyReplies && !productionEmptyReply && arm === 'B'
      ? cueAfterEmptySearches([...evidence.values()], projection) : projection
    evidence.set(exec.rootCallId, outgoing)
    return outgoing.text === original ? accepted : { ...accepted, content: [{ type: 'text', text: outgoing.text }] }
  })
  ctx.on('session/event', (session, event) => {
    const row = rows[session.id]
    if (!row) return
    if (event.type === 'tool/result') {
      const { message } = event.data
      row.results.push({ id: message.toolCallId, error: message.isError, text: text(message) })
    } else if (event.type === 'assistant/message') {
      const answer = text(event.data.message)
      if (answer.trim()) row.answer = answer
    } else if (event.type === 'turn/end') {
      const { reason } = event.data
      row.end = reason.kind
      if (reason.kind === 'error') row.failure = { code: reason.error.code, status: reason.error.status }
    } else return
    save()
  })
  ctx.on('llm/stream', async function* (options, next) {
    if (replayFinalization && options.purpose === finalizationPurpose) {
      const plan = plans.find(item => item.forceMarkers), row = rows[plan?.sessionId]
      assert.ok(arm === 'B' && row && !row.end && row.steps.length === 2 && !row.supplemental && !options.tools?.length)
      assert.deepEqual([options.provider, options.model], expectedRoute)
      const body = JSON.parse(text(options.messages[0]))
      assert.equal(body.question, plan.referenceKeyword ? `${plan.prompt}\n${knowledgeReferenceLabel}${plan.referenceKeyword}` : plan.prompt)
      if (plan.referenceKeyword) {
        assert.equal(body.reference_status, 'ok')
        assert.deepEqual(body.passages.map(part => part.reference_part), ['directory', 'detail'])
      }
      const evidence = knowledgePassages(row)
      assert.ok(body.passages.length > 0 && body.passages.every(input => evidence.some(hit => hit.citation_id === input.citation_id
        && hit.text === input.text && hit.start_line === input.from && hit.end_line === input.to)))
      row.supplemental = { reasoningEffort: options.reasoningEffort, tools: 0, usage: null }
      save()
      for await (const event of next()) {
        if (event.type === 'usage') row.supplemental.usage = event.usage
        if (event.type === 'finish') { row.supplemental.finish = event.reason.kind; save() }
        yield event
      }
      return
    }
    const row = rows[options.sessionId], plan = bySession.get(options.sessionId)
    const users = options.messages.filter(message => message.source?.kind === 'user')
    const expectedPrompt = plan?.referenceKeyword ? `${plan.prompt}\n${knowledgeReferenceLabel}${plan.referenceKeyword}` : plan?.prompt
    if (!isAgentLoopRequest(options) || options.purpose !== undefined || !row || row.end || users.length !== 1
      || users[0].source.rpcId !== plan.requestId || users[0].content.length !== (plan.referenceKeyword ? 2 : 1) || text(users[0]) !== expectedPrompt) {
      throw new Error('Only isolated evaluation turns may reach the provider')
    }
    assert.deepEqual([options.provider, options.model], expectedRoute, 'The comparison must use the pinned model route')
    if (!currentHoldout && row.steps.length >= (naturalEmptyReply ? naturalEmptyModelLimit : modelLimit)) {
      row.stop = 'model_limit'; save()
      throw new Error('Evaluation model limit reached')
    }
    const tools = (options.tools ?? []).map(tool => tool.name)
    const allowed = knowledge ? [plan.referenceKeyword ? 'knowledge_follow_reference' : 'knowledge_search'] : native
    assert.ok(tools.every(tool => allowed.includes(tool)), `Unexpected exposed ${arm} tools: ${tools.join(', ')}`)
    if (!row.steps.length) assert.deepEqual(tools.slice().sort(), allowed.slice().sort())
    const request = nativeSourceFiles ? withNativeSourceCheck(options, nativeSourceFiles)
      : definitionHint ? withDefinitionQueryHint(options) : queryHint ? withDocumentationQueryHint(options)
      : finishHint ? withFinalReplyHint(options) : options
    const step = { tools, receivedResults: options.messages.filter(message => message.role === 'tool').map(message => message.toolCallId),
      calls: [], usage: null }
    if (naturalEmptyReply) {
      step.emptyReply = verifyNaturalEmptyReplyStep(options, arm === 'B')
      step.providerDispatched = true
    }
    const description = request.tools?.find(tool => tool.name === 'knowledge_search')?.description
    if (description) {
      step.queryHintApplied = description.includes(documentationQueryHint)
      if (definitionHint !== undefined) step.definitionHintApplied = description.includes(definitionQueryHint)
    }
    if (finishHint && request !== options) step.finalReplyHintApplied = true
    row.steps.push(step)
    if (plan.gapQuestion) {
      // Reproduce A's first batch inside B's session. Only the second decision is under test.
      const n = row.steps.length
      let batch
      if (n === 1) {
        batch = plan.probeBatches?.[0] ?? JSON.parse(readFileSync(join(directory, 'report.json'))).results
          .find(item => item.arm === 'A' && item.id === row.id).steps[0].calls.map(call => call.args)
        assert.ok(batch.length)
      } else if (n === 2 && tools.includes('knowledge_search')) {
        const first = row.results.filter(result => step.receivedResults.includes(result.id))
        row.gap = gapSearch(plan.gapQuestion, row.steps[0].calls, first) ?? null
        batch = row.gap ? [row.gap] : plan.probeBatches?.[1]
      }
      if (batch?.length) {
        assert.ok(tools.includes('knowledge_search'))
        for (const [index, args] of batch.entries()) {
          const id = randomUUID(), name = 'knowledge_search'
          step.calls.push({ id, name, args })
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
        }
        step.syntheticDispatch = true
        save()
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (offlineExcerpts) {
        yield { type: 'text-delta', index: 0, text: 'Offline evidence probe.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
    if (nativeSourceCheck) {
      const scope = { source_product: 'postgresql', source_release: row.steps.length === 1 ? '16' : '17' }
      if (row.steps.length <= 2) {
        const args = { ...scope, mode: 'keyword', query: row.steps.length === 1 ? 'MERGE Synopsis'
          : '@source postgresql-17-merge.md | ## Synopsis' }
        const id = `native-source-check-${row.steps.length}`
        const block = { type: 'tool-call', name: 'knowledge_search', id, arguments: JSON.stringify(args) }
        step.calls.push({ id, name: block.name, args })
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        assert.ok(row.nativeCheck?.windows && !row.nativeCheck.error, JSON.stringify(row.nativeCheck))
        yield { type: 'text-delta', index: 0, text: 'Offline native source check passed.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      return
    }
    save()
    if (replayFinalization || plan.excerptSearches) {
      // Keep the archived search batches while dispatch and persistence stay in the native loop.
      const batch = row.steps.length - 1
      const batchCount = plan.searchBatches?.length ?? 1
      const searching = batch < batchCount
      assert.ok((searching && tools.includes(allowed[0])) || (batch === batchCount && tools.length === 0))
      if (searching) {
        const preceding = row.steps.slice(0, -1).reduce((sum, past) => sum + past.calls.length, 0)
        const batchSize = plan.searchBatches?.[batch] ?? plan.excerptSearches?.length
        const searches = plan.excerptSearches?.slice(preceding, preceding + batchSize).map(item => item.args)
          ?? (plan.referenceKeyword ? [{}] : [{ query: plan.replayQuery }, { query: plan.replayQuery }])
        for (const [index, args] of searches.entries()) {
          const call = { type: 'tool-call', id: randomUUID(), name: allowed[0], arguments: JSON.stringify(args) }
          step.calls.push({ id: call.id, name: call.name, args })
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
          yield { type: 'block-end', index, block: call }
        }
      } else if (replayFinalization) {
        const answer = plan.forceMarkers ? '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="glob">*</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
          : 'Normal control answer.'
        yield { type: 'text-delta', index: 0, text: answer.slice(0, 6) }
        yield { type: 'text-delta', index: 0, text: answer.slice(6) }
      } else {
        const evidence = excerptResults.get(options.sessionId)
        assert.equal(evidence.size, plan.excerptSearches.length)
        row.providerResults = verifySentenceResults(request, evidence)
        if (compareSingleTermCue) {
          const count = [...evidence.values()].filter(receipt => JSON.parse(receipt.text).data.retrieval?.note?.endsWith(singleTermEvidenceCue)).length
          assert.equal(count, Number(arm === 'B'))
          row.singleTermEvidenceCues = count
        }
        if (compareEmptyReplies) {
          const receiptCues = [...evidence.values()].filter(receipt => JSON.parse(receipt.text).data.final_reply_hint === emptyReplyCue).length
          const expectedCues = arm === 'B' && plan.excerptSearches.every(search => !search.expectedPassage && !search.baseline.length) ? 1 : 0
          assert.equal(receiptCues, productionEmptyReply ? 0 : expectedCues)
          if (productionEmptyReply) row.runtimeContext = verifyProductionEmptyReplyContext(request, expectedCues)
          row.emptyReplyCues = productionEmptyReply ? row.runtimeContext.cues : receiptCues
        }
        if (offlineExcerpts) yield { type: 'text-delta', index: 0, text: 'Offline control answer.' }
      }
      if (searching || replayFinalization || offlineExcerpts) {
        step.finish = searching ? 'tool-calls' : 'stop'
        save()
        yield { type: 'finish', reason: { kind: step.finish } }
        return
      }
      if (plan.excerptSearches) {
        assert.equal(request, options)
        step.providerDispatched = true
        save()
      }
    }
    for await (const event of (plan.excerptSearches ? next() : next(request))) {
      if (event.type === 'block-end' && event.block.type === 'tool-call') {
        const call = event.block
        if (!tools.includes(call.name)) {
          row.stop = 'unavailable_tool'; row.attemptedTool = call.name; save()
          throw new Error('Call to a tool absent from the current request')
        }
        const args = JSON.parse(call.arguments)
        const count = row.steps.reduce((total, past) => total + past.calls.length, 0)
        if (!currentHoldout && count >= toolLimit) {
          row.stop = 'tool_limit'; save()
          throw new Error('Evaluation tool limit reached')
        }
        step.calls.push({ id: call.id, name: call.name, args })
      }
      if (event.type === 'usage') step.usage = event.usage
      if (event.type === 'finish') { step.finish = event.reason.kind; save() }
      yield event
    }
  })
  save()
}

export function makeHostApi(login) {
  const origin = new URL(login).origin
  return fetch(login, { redirect: 'manual', signal: AbortSignal.timeout(8000) }).then(response => {
    assert.equal(response.status, 303)
    const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie)
    async function api(path, method = 'GET', body, contentType = 'application/json') {
      const reply = await fetch(new URL('/api/' + path, origin), { method, headers: { Cookie: cookie, Origin: origin,
        ...(body !== undefined && { 'Content-Type': contentType }) }, redirect: 'error', signal: AbortSignal.timeout(30000),
      body: body === undefined || contentType !== 'application/json' ? body : JSON.stringify(body) })
      assert.ok(reply.ok, `${method} ${path}: ${reply.status}`)
      return reply.json()
    }
    async function call(method, request) {
      const { result } = await api(method, 'POST', { type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } })
      assert.ok(result?.ok, `${method}: ${result?.error?.code}`)
      return result.value
    }
    return { api, call }
  })
}

function knowledgePassages(row) {
  const received = new Set(row.steps.flatMap(step => step.receivedResults))
  return row.results.filter(result => !result.error && received.has(result.id)).flatMap(result => {
    const value = JSON.parse(result.text)
    return value.data?.matches ?? [...(value.data?.directory_matches ?? []), ...(value.data?.reference_matches ?? [])]
  })
}

async function run(runId, input, count, mode, excerptPlanPath, offlineExcerpts, caseId) {
  const compareBudget = mode === '--compare-budget', compareQueryHint = mode === '--compare-query-hint'
  const compareFinalHint = mode === '--compare-final-hint'
  const validateCompatibility = mode === '--validate-compatibility'
  const validateReleases = mode === '--validate-releases' || compareFinalHint || validateCompatibility
  const tunedKnowledge = mode === tunedKnowledgeMode
  const compareDefinitionHint = mode === definitionHintMode
  const compareShortMethodGuard = mode === shortMethodGuardMode
  const compareExactDefinitionTransfer = mode === exactDefinitionTransferMode || compareShortMethodGuard
  const compareExactDefinition = mode === exactDefinitionMode || compareExactDefinitionTransfer
  const compareKnowledgePair = compareDefinitionHint || compareExactDefinition
  const repeatNativeSource = mode === nativeSourceTreatmentMode
  const compareNativeSource = mode === nativeSourceMode || repeatNativeSource
  const compareGap = mode === gapMode
  const compareSyntax = mode === syntaxMode
  const compareCoverageSearch = mode === coverageMode || compareSyntax
  const compareOverall = mode === overallKnowledgeMode || compareNativeSource || compareGap || compareCoverageSearch
  const currentHoldout = mode === currentHoldoutMode || tunedKnowledge || compareKnowledgePair || compareOverall
  const useEmbedding = currentHoldout && !(compareNativeSource && offlineExcerpts)
  const compareHoldout = mode === '--compare-holdout' || currentHoldout
  const confirmCombined = mode === '--validate-combined'
  const compareCombined = mode === '--compare-combined' || confirmCombined
  const compareRanking = mode === '--validate-keyword-ranking'
  const compareKeywordNavigation = mode === keywordNavigationMode
  const compareSingleTermCue = mode === singleTermEvidenceMode
  const naturalEmptyReply = mode === naturalEmptyReplyMode
  assert.ok(caseId === undefined || naturalEmptyReply && count === 1, 'A case ID requires a single-case natural comparison')
  const productionEmptyReply = mode === productionEmptyReplyMode
  const compareEmptyReplies = mode === emptyReplyMode || productionEmptyReply
  const compareKeywordOnly = compareKeywordNavigation || compareEmptyReplies || compareSingleTermCue
  const compareNavigation = mode === excerptNavigationMode
  const compareDeduplication = mode === excerptDedupMode, compareCoverage = mode === excerptCoverageMode || compareNavigation
  const compareHeldoutBaseline = mode === excerptHoldoutMode
  const compareExcerpts = mode === excerptMode || compareDeduplication || compareCoverage || compareHeldoutBaseline || compareKeywordOnly
  const compareExcerptVariants = compareDeduplication || compareCoverage
  const replayReferenceFinalization = mode === '--validate-native-reference-finalization'
  const replayFinalization = mode === '--validate-native-finalization' || replayReferenceFinalization
  const knowledgePairIds = compareExactDefinitionTransfer ? exactDefinitionTransferIds : definitionHintIds
  assert.match(runId ?? '', /^[a-z0-9-]{1,64}$/)
  assert.ok(compareSyntax ? count === 6 : compareCoverageSearch ? count === coverageIds.length : compareGap ? count === (offlineExcerpts ? 12 : 8) : compareNativeSource ? [1, 3, 8].includes(count) : compareOverall ? [12, 24].includes(count) : compareHoldout ? count === (tunedKnowledge ? tunedKnowledgeIds.length + 1
    : compareKnowledgePair ? knowledgePairIds.length : formalHoldoutIds.length)
    : Number.isInteger(count) && count >= 1 && count <= 8)
  const runtime = fileURLToPath(new URL('../', import.meta.url))
  const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
  const evals = fileURLToPath(new URL('../../../evals/', import.meta.url))
  const priorDefinition = join(runtime, '.state', 'knowledge-short-method-before-20261211.py')
  if (compareShortMethodGuard) {
    assert.equal(createHash('sha256').update(readFileSync(priorDefinition)).digest('hex'), priorDefinitionSha256)
  }
  assert.ok(patchKnowledgeToolScope(runtime).targets.every(target => target.state === 'patched'))
  const manifestBytes = readFileSync(join(input, 'manifest.json'))
  const manifest = JSON.parse(manifestBytes)
  const syntheticNotes = compareOverall && manifest.suite === syntheticNotesSuite
  const taggedCorpus = !syntheticNotes && (validateReleases || compareHoldout || compareCombined || compareRanking
    || replayFinalization || compareExcerpts || naturalEmptyReply)
  const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
  if (compareCoverageSearch) {
    assert.equal(manifestSha256, 'dd65d80e4f30052bae835dff959d751d7892eafa0bff9aba50297fd086231350')
    assert.equal(excerptPlanPath, undefined)
  }
  const probes = new Map()
  if (compareGap) {
    assert.equal(manifestSha256, 'dd65d80e4f30052bae835dff959d751d7892eafa0bff9aba50297fd086231350')
    if (offlineExcerpts) {
      assert.equal(excerptPlanPath, undefined)
      const archived = readFileSync(join(runtime, '.state/knowledge-plugin-ab-overall-tech-dec11/report.json'))
      assert.equal(createHash('sha256').update(archived).digest('hex'), '882410c09e42e20851315c6b2e3df9f09b82a6b8f7d1cbfccd0837dc801e6f87')
      for (const item of gapCases(manifest)) {
        const prior = JSON.parse(archived).results.find(row => row.id === item.id && row.arm === 'B')
        const terms = sourceClues(item.question).map(({ query }) => ({ query, mode: 'keyword' }))
        probes.set(item.id, prior ? prior.steps.map(step => step.calls.map(call => call.args))
          : [terms.length ? terms : [{ query: item.question.split('？')[0], mode: 'keyword' }]])
      }
    }
  }
  const excerptPlanBytes = compareExcerpts || naturalEmptyReply ? readFileSync(excerptPlanPath) : null
  const rawPlan = excerptPlanBytes && JSON.parse(excerptPlanBytes)
  if (naturalEmptyReply) {
    assert.equal(rawPlan.suite, transferEmptyReplySuite)
    assert.equal(rawPlan.manifestSha256, manifestSha256)
  }
  const naturalCases = naturalEmptyReply ? independentEmptyReplyPlan(rawPlan).cases
    .filter(item => caseId === undefined || item.id === caseId)
    .map(({ id, question, split, claims, passages, searches }) =>
      ({ id, question, split, claims, passages, scope: searches[0].scope })) : undefined
  const transferEmptyReplies = productionEmptyReply && rawPlan?.suite === transferEmptyReplySuite
  const independentEmptyReplies = compareEmptyReplies && (rawPlan?.suite === independentEmptyReplySuite || transferEmptyReplies)
  const fixedCueCohort = independentEmptyReplies || compareSingleTermCue
  if (productionEmptyReply) assert.ok(independentEmptyReplies, 'The production cue comparison requires a frozen double-empty cohort')
  const excerptPlan = compareSingleTermCue ? singleTermEvidencePlan(rawPlan)
    : independentEmptyReplies ? independentEmptyReplyPlan(rawPlan) : naturalEmptyReply ? null : rawPlan
  const compareExcerptHoldout = compareKeywordOnly || compareHeldoutBaseline || compareCoverage && excerptPlan?.split === 'holdout'
  if (excerptPlan) assert.equal(excerptPlan.manifestSha256, manifestSha256)
  if (excerptPlan && !fixedCueCohort) {
    assert.equal(excerptPlan.excerptBytes, 384)
    assert.equal(excerptPlan.split, compareExcerptHoldout ? 'holdout' : undefined)
    assert.deepEqual(excerptPlan.cases.map(item => [item.id, item.archiveArm]),
      compareExcerptHoldout ? excerptHoldoutIds.map(id => [id, 'B'])
        : [['f-p08', 'A'], ['f-g03', 'A'], ['f-x03', 'B'], ['f-p03', 'B'], ['f-i10', 'B']])
    assert.ok(excerptPlan.cases.every(item => item.searches.length === 2))
    if (compareExcerptHoldout) assert.deepEqual(excerptPlan.cases.map(item => item.searchBatches),
      excerptHoldoutIds.map(id => id === 'f-p13' ? [1, 1] : [2]))
  }
  const workspace = resolve(input, 'corpus')
  const files = manifest.documents.map(({ file, sha256 }) => {
    assert.match(file, syntheticNotes ? /^[\p{L}\p{N}][\p{L}\p{N}._-]*\.(?:md|txt)$/u : /^[a-z0-9.-]+\.md$/)
    assert.equal(createHash('sha256').update(readFileSync(join(workspace, file))).digest('hex'), sha256)
    return file
  })
  const entries = readdirSync(workspace, { withFileTypes: true })
  assert.ok(entries.every(entry => entry.isFile()), 'Only regular frozen files may be in the workspace')
  assert.deepEqual(entries.map(entry => entry.name).sort(), files.slice().sort())
  const selectedIds = compareBudget ? budgetCases : compareQueryHint ? queryHintCases : compareCombined ? combinedCases : null
  const activatedHoldoutIds = compareHeldoutBaseline ? excerptPlan.cases.filter(item =>
    deduplicateSentenceSearches(item.searches).some(search => search.additional.length)).map(item => item.id) : []
  const selectedExcerptCases = excerptPlan?.cases.filter(item => fixedCueCohort || (compareKeywordOnly
    ? item.id === 'f-x09' || compareEmptyReplies && offlineExcerpts && item.id === 'f-g11'
    : !compareHeldoutBaseline || offlineExcerpts || activatedHoldoutIds.includes(item.id)))
  let syntaxCases
  if (compareSyntax) {
    const raw = readFileSync(join(evals, 'cases/asterism-knowledge-syntax-probes-v1.json'), 'utf8').replaceAll('\r\n', '\n')
    assert.equal(createHash('sha256').update(raw).digest('hex'), 'c16ff3fc2bab3e655efc32a346023b0363577ef9df26221039dc0e2c660a87ea')
    // The synthetic probes fix the document edition. The agent still chooses its own search strings.
    syntaxCases = [{ ...manifest.cases.find(c => c.id === 'f-p12'), queries: [] },
      ...JSON.parse(raw).slice(0, 5).map(({ id, question, release, claims }) => ({
        id, question: question.replace('PostgreSQL ' + release, 'PostgreSQL ' + release + ' 文档'),
        split: 'probe', claims, queries: [],
      }))]
  }
  const cases = syntaxCases ?? naturalCases ?? (compareCoverageSearch ? coverageIds.map(id => ({ ...manifest.cases.find(c => c.id === id), queries: [] }))
    : compareGap ? gapCases(manifest).slice(0, count) : compareNativeSource ? (offlineExcerpts ? ['f-p12'] : syntheticNotes ? nativeSourceSynthetic : nativeSourceTechnical)
    .map(id => manifest.cases.find(item => item.id === id)) : compareOverall ? overallKnowledgeCases(manifest)
    : tunedKnowledge ? [...formalHoldoutCases(manifest).filter(item => tunedKnowledgeIds.includes(item.id)), tunedBackgroundCase]
    : compareExactDefinitionTransfer ? exactDefinitionTransferCases(manifest)
    : compareKnowledgePair ? formalHoldoutCases(manifest).filter(item => knowledgePairIds.includes(item.id))
    : compareHoldout ? formalHoldoutCases(manifest) : confirmCombined ? combinedValidationCases(manifest)
    : fixedCueCohort ? selectedExcerptCases.map(({ id, question, queries, split, claims, passages, modes }) =>
      ({ id, question, queries, split, claims, ...(passages && { passages }), ...(modes && { modes }) }))
    : selectedExcerptCases ? selectedExcerptCases.map(plan => manifest.cases.find(item => item.id === plan.id))
    : replayReferenceFinalization ? [referenceTrial, manifest.cases.find(item => item.id === 'f-p03')]
    : compareRanking ? keywordRankingCases(manifest) : replayFinalization ? ['f-i02', 'f-p03'].map(id => manifest.cases.find(item => item.id === id))
    : validateCompatibility ? [compatibilityCase]
    : validateReleases ? releaseValidationCases(manifest)
    : selectedIds ? selectedIds.map(id => manifest.cases.find(item => item.id === id))
    : manifest.cases.filter(item => item.split !== 'holdout').slice(0, count))
  assert.equal(cases.length, count)
  const expectHoldout = !compareExactDefinitionTransfer && (compareHoldout || compareExcerptHoldout || naturalEmptyReply)
  if (!compareOverall) assert.ok(cases.every(item => item && (item.split === 'holdout') === expectHoldout))
  if (compareHoldout) assert.equal(files.length, syntheticNotes ? 24 : 11)
  if (compareQueryHint || compareCombined || compareRanking) {
    assert.ok(cases.every(item => item.split === 'development'))
    assert.equal(manifest.counts?.development, 36)
  }
  const arms = compareNativeSource ? offlineExcerpts || repeatNativeSource ? ['C'] : ['A', 'B', 'C'] : tunedKnowledge || compareGap && offlineExcerpts ? ['B'] : ['A', 'B']
  const resumeBytes = (mode === currentHoldoutMode || compareOverall) && excerptPlanPath && readFileSync(resolve(excerptPlanPath))
  const previous = resumeBytes && JSON.parse(resumeBytes)
  if (compareGap && previous) {
    assert.equal(previous.comparison.B, 'replay-first-batch-fill-missing-product')
    assert.equal(previous.comparison.manifestSha256, manifestSha256)
    assert.equal(previous.comparison.offline, false)
    assert.deepEqual(previous.model, expectedRoute)
    assert.deepEqual(previous.manifest.cases, cases)
  }
  const resumedRows = !previous ? [] : compareGap ? previous.results.filter(row => row.end === 'completed')
    : completedHoldoutPairs(previous, manifestSha256, cases)
  const resumedIds = new Set(resumedRows.map(row => row.id))
  const usesKnowledge = arm => arm === 'B' || arm === 'C' || compareGap || compareCoverageSearch || compareKnowledgePair || compareBudget || compareQueryHint || validateReleases || compareCombined || compareRanking
    || replayFinalization || compareExcerpts || naturalEmptyReply
  const lockBudget = compareQueryHint || validateReleases || compareHoldout || compareCombined || compareRanking || replayFinalization
    || compareExcerpts || naturalEmptyReply
  const directory = join(runtime, '.state', 'knowledge-plugin-ab-' + runId)
  mkdirSync(directory)
  const processes = [], diagnostic = []
  const searchRequests = previous ? previous.searchRequests.filter(search =>
    resumedRows.some(row => row.id === search.id && row.arm === search.arm)) : []
  const definitionSelections = []
  const db = join(directory, 'knowledge.db')
  const report = { model: expectedRoute, modelLimit: currentHoldout ? null : naturalEmptyReply ? naturalEmptyModelLimit : modelLimit,
    toolLimit: currentHoldout ? null : toolLimit,
    manifest: fixedCueCohort ? { ...manifest, suite: excerptPlan.suite, counts: { holdout: cases.length }, cases }
      : compareQueryHint || taggedCorpus || compareNativeSource ? { ...manifest, cases } : manifest,
    results: [...resumedRows], diagnostic, searchRequests,
    ...(compareExactDefinition && { definitionSelections }),
    ...(resumeBytes && { resumedPairs: resumedRows.filter(r => r.arm === 'B').length, resumeSha256: createHash('sha256').update(resumeBytes).digest('hex') }),
    ...(compareGap && { unchangedIds: [] }),
    ...(replayReferenceFinalization && { syntheticDocuments: referenceTrialDocuments.map(([file, content]) => ({ file, sha256: createHash('sha256').update(content).digest('hex') })) }),
    comparison: naturalEmptyReply ? { A: 'natural-search-cue-off', B: 'natural-search-cue-on', split: 'holdout',
      cohort: transferEmptyReplySuite, manifestSha256, planSha256: createHash('sha256').update(excerptPlanBytes).digest('hex'),
      ...(caseId !== undefined && { caseId,
        memoryToolsSha256: createHash('sha256').update(readFileSync(join(runtime, 'plugins/memory-tools/src/index.ts'))).digest('hex') }),
      cueLocation: 'runtime-context', knowledgeSearchLimit: 2, modelRequestsLimit: cases.length * arms.length * naturalEmptyModelLimit }
      : currentHoldout ? { ...(compareCoverageSearch ? { A: 'current-knowledge-defaults',
        B: compareSyntax ? 'fill-vacant-postgres-syntax-slot' : 'empty-technical-product-coverage' }
        : compareGap ? { A: 'current-knowledge-defaults', B: 'replay-first-batch-fill-missing-product',
        offline: offlineExcerpts, sharedFirstStep: true }
        : compareShortMethodGuard ? { A: 'prior-exact-definition-rule', B: 'scope-short-go-method',
        cohort: knowledgePairIds, priorDefinitionSha256,
        currentDefinitionSha256: createHash('sha256').update(readFileSync(join(evals, 'replay_knowledge_exact_definition.py'))).digest('hex'),
        treatment: 'Short Go methods require a matching receiver or package before reserving one of the three existing slots.' }
        : compareKnowledgePair ? { A: 'current-knowledge-defaults',
        B: compareExactDefinition ? 'knowledge-reserve-exact-definition' : 'knowledge-definition-query-hint',
        cohort: knowledgePairIds, treatment: compareExactDefinition ? 'one existing result slot for a unique definition or scoped SQL syntax' : definitionQueryHint }
        : { B: 'current-knowledge-defaults',
        ...(tunedKnowledge ? { cohort: 'four prior misses, one positive, one private-fact and one model-background control' } : { A: 'native-frozen-docs' }) }),
        ...(compareNativeSource && { C: 'current-knowledge-with-one-native-source-check', offline: offlineExcerpts,
          treatmentOnly: repeatNativeSource }),
        split: compareSyntax ? 'targeted-syntax' : compareGap ? 'recombined' : compareOverall ? syntheticNotes ? 'synthetic' : 'holdout+development'
          : compareExactDefinitionTransfer ? 'development' : 'holdout', manifestSha256,
        knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: useEmbedding, emptyReplyCue: true,
        combinedKeywords: false, navigationFilter: false, supplementalFinalization: false, sessionWaitLimitMs: 75_000 }
      : compareHoldout ? { A: 'native-frozen-docs', B: 'knowledge-frozen-docs-two-search-limit',
      split: 'holdout', manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
      knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false }
      : replayFinalization ? { A: 'replayed-native-stream', B: 'replayed-native-stream-and-supplemental-answer', supplementalRequestLimit: 1 }
      : compareKeywordNavigation ? { A: 'keyword-navigation-filter-off', B: 'keyword-navigation-filter-on', split: 'holdout',
        offline: offlineExcerpts, modelRequestsPerTurn: offlineExcerpts ? 0 : 1, manifestSha256,
        planSha256: createHash('sha256').update(excerptPlanBytes).digest('hex'), archiveSha256: excerptPlan.archiveSha256 }
      : compareSingleTermCue ? { A: 'single-term-current-note', B: 'single-term-evidence-cue', split: 'holdout',
        offline: offlineExcerpts, modelRequestsPerTurn: offlineExcerpts ? 0 : 1, manifestSha256,
        planSha256: createHash('sha256').update(excerptPlanBytes).digest('hex'), cue: singleTermEvidenceCue, cohort: singleTermEvidenceSuite }
      : compareEmptyReplies ? { A: 'double-empty-default-answer', B: 'double-empty-evidence-gap-cue', split: 'holdout',
        offline: offlineExcerpts, modelRequestsPerTurn: offlineExcerpts ? 0 : 1, manifestSha256,
        planSha256: createHash('sha256').update(excerptPlanBytes).digest('hex'), archiveSha256: excerptPlan.archiveSha256, cue: emptyReplyCue,
        ...(productionEmptyReply && { cueLocation: 'runtime-context' }),
        ...(independentEmptyReplies && { cohort: excerptPlan.suite }) }
      : excerptPlan ? { A: compareNavigation ? 'omit-excerpts-covered-by-complete-results'
        : compareCoverage ? 'same-excerpts-with-exact-turn-deduplication'
        : compareDeduplication ? 'bounded-sentence-excerpts' : 'fixed-keywords-top-three',
        B: compareNavigation ? 'omit-pure-page-navigation-excerpts'
          : compareCoverage ? 'omit-excerpts-covered-by-complete-results' : compareDeduplication ? 'same-excerpts-with-exact-turn-deduplication'
          : compareExcerptHoldout ? 'same-top-three-plus-deduplicated-sentence-excerpts' : 'same-top-three-plus-bounded-sentence-excerpts',
        manifestSha256, ...(compareExcerptHoldout && { split: 'holdout' }),
        ...(compareHeldoutBaseline && { screenedHoldoutIds: excerptHoldoutIds, activatedHoldoutIds }),
        planSha256: createHash('sha256').update(excerptPlanBytes).digest('hex'), archiveSha256: excerptPlan.archiveSha256,
        rankingSha256: excerptPlan.rankingSha256, excerptBytes: excerptPlan.excerptBytes, offline: offlineExcerpts,
        modelRequestsPerTurn: offlineExcerpts ? 0 : 1, fixedEvidence: selectedExcerptCases.map(({ searches, ...item }) =>
          compareExcerptVariants ? { ...item, strictEvidence: { A: item.strictEvidence.B, B: item.strictEvidence.B } } : item) }
      : compareRanking ? { A: 'scoped-prior-combined-keywords', B: 'scoped-ranked-combined-keywords',
        split: 'development', selection: 'targeted-ranking-transfer', manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false }
      : compareCombined ? { A: 'scoped-default-keywords', B: 'scoped-prior-combined-keywords',
        split: 'development', ...(confirmCombined && { selection: 'independent-development-validation',
          manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'), fixedQueriesArm: 'B' }),
        knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false }
      : compareBudget ? { A: 'knowledge-default', B: 'knowledge-two-search-limit' }
      : compareQueryHint ? { A: 'question-language-query-hint', B: 'documentation-language-identifier-version-hint',
        knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false, originalQueryHint, documentationQueryHint }
        : compareFinalHint ? { A: 'version-scope-default-final', B: 'version-scope-final-reply-hint',
          knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false, finalReplyHint }
        : validateReleases ? { A: 'version-scope-repeat-1', B: 'version-scope-repeat-2',
          ...(validateCompatibility && { expectedSourceScope: 'unrestricted', purpose: 'runtime-version' }),
          knowledgeSearchLimit: 2, candidatesPerQuery: 3, embeddingEnabled: false }
        : { A: 'native', B: 'knowledge-default' } }
  const save = () => saveJson(join(directory, 'report.json'), report)
  function start(executable, args, cwd, environment, pattern, onLine = () => {}) {
    const child = spawn(executable, args, { cwd, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const done = new Promise(resolve => child.once('close', resolve))
    processes.push({ child, done })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Isolated service startup timed out')), 42000)
      for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
        onLine(line)
        const match = pattern.exec(line)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
      child.once('error', reject)
      void done.then(() => { clearTimeout(timer); reject(new Error('Isolated service exited before ready')) })
    })
  }
  const excerptSearchesFor = (id, arm) => {
    const { searches, searchBatches } = excerptPlan.cases.find(item => item.id === id)
    if (fixedCueCohort) return searches
    if (compareKeywordOnly) {
      assert.deepEqual(searches.map(search => search.baseline.length), id === 'f-x09' ? [3, 0] : [1, 0])
      assert.equal(searches[0].baseline.every(isPurePageNavigation), id === 'f-x09')
      const filtered = id === 'f-x09' && (compareEmptyReplies || arm === 'B')
      return searches.map(search => ({ ...search, baseline: filtered ? [] : search.baseline, additional: [] }))
    }
    if (compareCoverage) {
      const deduplicated = deduplicateSentenceSearches(searches)
      return compareNavigation || arm === 'B' ? omitCoveredSentenceExcerpts(deduplicated, searchBatches ?? [searches.length]) : deduplicated
    }
    return (compareDeduplication || compareHeldoutBaseline) && arm === 'B' ? deduplicateSentenceSearches(searches) : searches
  }
  const plans = Object.fromEntries(arms.map(arm => [arm, cases.map(item => ({ id: item.id, sessionId: randomUUID(),
    requestId: usesKnowledge(arm) ? knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length) : randomUUID(),
    prompt: prompt(item), ...(excerptPlan && { excerptSearches: excerptSearchesFor(item.id, arm) }),
    ...(compareGap && arm === 'B' && { gapQuestion: item.question, probeBatches: probes.get(item.id) }),
    ...(compareExcerptHoldout && { searchBatches: excerptPlan.cases.find(plan => plan.id === item.id).searchBatches }),
    ...(replayFinalization && { replayQuery: item.queries[0], referenceKeyword: item.referenceKeyword,
      forceMarkers: item.id !== 'f-p03' }) }))]))
  const plannedSearches = new Map(arms.flatMap(arm => plans[arm].map(row => [row.requestId, { arm, ...row }])))
  const definitionTargets = join(directory, 'definition-targets.json')
  if (compareExactDefinition) {
    const targetArms = compareShortMethodGuard ? ['A', 'B'] : ['B']
    saveJson(definitionTargets, Object.fromEntries(targetArms.flatMap(arm => plans[arm].map((plan, index) => {
      const question = cases[index].question
      return [plan.requestId, { sessionId: plan.sessionId, question,
        selector: arm === 'A' ? 'prior' : 'current',
        releases: knowledgeSourceScopes(question).filter(scope => scope.product === 'postgresql').map(scope => scope.release) }]
    }))))
  }
  try {
    const identity = spawnSync(join(backend, '.venv/Scripts/python.exe'), ['-c',
      'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
    assert.equal(identity.status, 0)
    const [python, packages] = JSON.parse(identity.stdout)
    const cache = join(runtime, '.state/em014-b')
    const embeddingRevision = '46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
    const embeddingPath = join(cache, 'model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots', embeddingRevision)
    if (useEmbedding) assert.ok(existsSync(embeddingPath), 'The frozen local embedding must already be available')
    // Answerable controls need stable citation IDs across the isolated offline and live runs.
    const useExcerptFixtureBackend = compareExcerpts && (!productionEmptyReply || transferEmptyReplies)
    const startBackend = (ranking, navigationFilter = false) => start(python, ['-m', 'uvicorn', compareExactDefinition ? 'knowledge_exact_definition_trial:app'
      : ranking === 'prior' ? 'knowledge_prior_keyword_app:app'
      : useExcerptFixtureBackend ? 'knowledge_sentence_excerpt_trial:app' : 'app.main:app',
      '--host', '127.0.0.1', '--port', '0'], backend,
      { ...process.env, PYTHONPATH: currentHoldout ? [packages, join(cache, 'venv/Lib/site-packages'), ...(compareExactDefinition ? [evals] : [])].join(delimiter)
        : ranking === 'prior' || useExcerptFixtureBackend ? [packages, evals].join(delimiter) : packages,
        ...(useEmbedding && { HF_HUB_OFFLINE: '1', MEMORYHUB_EVENT_VECTOR_SEARCH: '0',
          MEMORYHUB_EMBEDDING_MODEL: 'BAAI/bge-small-zh-v1.5', MEMORYHUB_EMBEDDING_REVISION: embeddingRevision,
          MEMORYHUB_EMBEDDING_MODEL_DIR: embeddingPath }),
        ...(useExcerptFixtureBackend && { ASTERISM_EXCERPT_RUN: directory, ASTERISM_EXCERPT_MANIFEST: join(input, 'manifest.json') }),
        ...(compareExactDefinition && { ASTERISM_EXACT_DEFINITION_TARGETS: definitionTargets,
          ASTERISM_EXACT_DEFINITION_PRIOR: compareShortMethodGuard ? priorDefinition : '' }),
        MEMORYHUB_DATABASE_URL: 'sqlite:///' + db.replaceAll('\\', '/'), MEMORYHUB_CHROMA_PATH: '',
        MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH: useEmbedding ? '1' : '0',
        MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH: ranking === 'default' ? '0' : '1',
        MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER: navigationFilter ? '1' : '0' },
      /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/, line => {
        const definitionMarker = 'knowledge-exact-definition '
        if (compareExactDefinition && line.startsWith(definitionMarker)) {
          const event = JSON.parse(line.slice(definitionMarker.length))
          const plan = plannedSearches.get(event.requestId)
          assert.ok(plan && (plan.arm === 'B' || compareShortMethodGuard))
          assert.equal(event.selector, plan.arm === 'A' ? 'prior' : 'current')
          const { requestId: _request, ...selection } = event
          definitionSelections.push({ id: plan.id, arm: plan.arm, ...selection })
        }
        const match = /"GET (\/knowledge\/sessions\/[^ ]+\/search\?[^ ]+) HTTP\/[0-9.]+" (\d{3})/.exec(line)
        if (match) {
          const url = new URL(match[1], 'http://127.0.0.1')
          const [, , , sessionId, , requestId] = url.pathname.split('/')
          const plan = plannedSearches.get(requestId)
          if (plan?.sessionId === sessionId) searchRequests.push({ id: plan.id, arm: plan.arm, query: url.searchParams.get('q'),
            ...(compareCoverageSearch && { coverageProducts: url.searchParams.getAll('coverage_product') }),
            ...(compareSyntax && { syntaxRequested: url.searchParams.has('sql_syntax') }),
            status: Number(match[2]), ...(currentHoldout && { mode: url.searchParams.get('mode') ?? 'keyword' }),
            ...(taggedCorpus && { sourceProduct: url.searchParams.get('source_product'),
              sourceRelease: url.searchParams.get('source_release') }) })
        }
      })
    const standardBackend = await startBackend(compareRanking ? 'prior' : compareExcerpts || naturalEmptyReply ? 'ranked' : 'default',
      compareEmptyReplies || naturalEmptyReply || compareSingleTermCue)
    // Separate process flags over one database keep imported document IDs and rank ties identical.
    const combinedBackend = compareKeywordNavigation ? await startBackend('ranked', true)
      : compareRanking ? await startBackend('ranked') : compareCombined ? await startBackend('prior') : standardBackend
    const backends = { A: standardBackend, B: combinedBackend, C: combinedBackend }
    const host = Object.fromEntries(await Promise.all(arms.map(async arm => {
      const knowledge = usesKnowledge(arm)
      const backendUrl = backends[arm]
      const patch = join(directory, `host-${arm}.json`)
      writeFileSync(patch, JSON.stringify([
        { id: 'llm-retry', disabled: true },
        { id: 'session-persistence-jsonl', config: { root: join(directory, `sessions-${arm}`), compression: 'none' } },
        { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
        { id: 'storage-json', config: { root: join(directory, `storage-${arm}`) } },
        { insert: [...(knowledge ? [
          { id: 'memoryhub-service-bridge', name: join(runtime, 'plugins/service-bridge/src/index.ts'), config: { sessionLibraries: true, backendUrl } },
          { id: 'memoryhub-memory-tools', name: join(runtime, 'plugins/memory-tools/src/index.ts'),
            inject: replayFinalization && arm === 'B' ? ['memoryhubLibraryBackend', 'llm', 'agents'] : ['memoryhubLibraryBackend'],
            config: { sessionLibraries: true, knowledgeSearchBudget: lockBudget || arm === 'B' && compareBudget,
              ...(compareKnowledgePair && { knowledgeGoDefinitions: false }),
              ...(mode === coverageMode && { knowledgeTechnicalCoverage: arm === 'B' }),
              ...(compareSyntax && arm === 'B' && { knowledgePostgresSyntax: 'fill' }),
              ...((productionEmptyReply || naturalEmptyReply || currentHoldout) && (arm !== 'A' || compareKnowledgePair || compareGap || compareCoverageSearch) && { knowledgeEmptyReplyCue: true }),
              ...(currentHoldout && knowledge && { knowledgeVectorSearch: true }),
              ...(replayFinalization && arm === 'B' && { knowledgeFinalization: true }) } },
        ] : []), { id: name, name: fileURLToPath(import.meta.url), config: { directory, workspace, arm, knowledge,
          queryHint: compareQueryHint && arm === 'B', ...(compareDefinitionHint && { definitionHint: arm === 'B' }),
          finishHint: compareFinalHint && arm === 'B', replayFinalization, offlineExcerpts,
          appendExcerpts: compareExcerptVariants || arm === 'B', omitNavigation: compareNavigation && arm === 'B', compareEmptyReplies,
          productionEmptyReply, naturalEmptyReply, compareSingleTermCue, currentHoldout,
          ...(arm === 'C' && { nativeSourceFiles: files }), nativeSourceCheck: compareNativeSource && offlineExcerpts,
          plans: plans[arm] } }] },
      ]))
      const login = await start(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web',
        '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], workspace,
      { ...process.env, DSH_HOME: join(runtime, '.state'), DSH_AGENTS_HOME: join(directory, `agents-${arm}`) },
      /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
      const api = await makeHostApi(login)
      await api.call('workspace/create', { path: workspace })
      return [arm, api]
    })))
    const knowledgeHost = host.B ?? host.C
    for (const file of files) {
      const labels = taggedCorpus ? releaseLabelsForFixture(file) : {}
      const uploaded = await knowledgeHost.api('memoryhub/knowledge-upload?' + new URLSearchParams({ filename: file, ...labels }),
        'POST', readFileSync(join(workspace, file)), 'application/octet-stream')
      if (taggedCorpus) assert.deepEqual([uploaded.source_product, uploaded.source_release], [labels.source_product, labels.source_release])
    }
    if (useEmbedding) {
      const deadline = Date.now() + 180_000
      do {
        const reply = await fetch(new URL('/knowledge/vector-status', backends.B), { signal: AbortSignal.timeout(8000) })
        assert.equal(reply.status, 200)
        report.vectorReady = await reply.json()
        if (report.vectorReady.status === 'ready' && report.vectorReady.indexed_chunks > 0) break
        assert.equal(report.vectorReady.status, 'indexing', 'Vector search failed to initialize')
        await wait(1000)
      } while (Date.now() < deadline)
      assert.equal(report.vectorReady.status, 'ready')
      assert.ok(report.vectorReady.indexed_chunks > 0)
      assert.equal(report.vectorReady.indexed_chunks, report.vectorReady.current_chunks)
      save()
      console.log(`Knowledge index ready: ${report.vectorReady.indexed_chunks} chunks, ${cases.length} frozen questions`)
    }
    if (replayReferenceFinalization) for (const [filename, content] of referenceTrialDocuments) {
      await host.B.api('memoryhub/knowledge-upload?' + new URLSearchParams({ filename }), 'POST', content, 'application/octet-stream')
    }
    if (excerptPlan && !compareKeywordOnly) {
      const verify = async hit => host.B.api('memoryhub/knowledge?' + new URLSearchParams({ action: 'source', id: hit.document_id,
        version: hit.version, chunk: hit.chunk }))
      const navigationSources = new Map()
      for (const item of excerptPlan.cases) for (const search of item.searches) {
        for (const hit of search.additional) {
          const source = await verify(hit)
          matchesExcerpt(hit, source)
          if (compareNavigation && isPurePageNavigation(source)) navigationSources.set(source.citation_id, source)
        }
      }
      if (compareNavigation) report.navigationSources = [...navigationSources.values()]
    } else if (!excerptPlan && !naturalEmptyReply) {
      const probeSessionId = randomUUID(), probeRequestId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
      assert.equal((await knowledgeHost.call('session/create', { sessionId: probeSessionId, cwd: workspace })).sessionId, probeSessionId)
      const probeScope = new URLSearchParams({ session_id: probeSessionId })
      await knowledgeHost.api('memoryhub/session-binding?' + probeScope, 'PUT', { new_library_name: 'Offline retrieval calibration' })
      probeScope.set('request_id', probeRequestId)
      const probeReceipt = await knowledgeHost.api('memoryhub/prompt-library?' + probeScope, 'PUT', { library_id: 'knowledge' })
      assert.deepEqual([probeReceipt.session_id, probeReceipt.request_id, probeReceipt.library?.id], [probeSessionId, probeRequestId, 'knowledge'])
      for (const item of cases) for (const q of item.queries) {
        const target = new URL(`/knowledge/sessions/${probeSessionId}/prompts/${probeRequestId}/search`, backends.B)
        target.search = new URLSearchParams({ q, fallback: 'true', language_hints: 'true' }).toString()
        const response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(8000) })
        assert.ok(response.ok, `Fixed search returned ${response.status}`)
        const result = await response.json()
        diagnostic.push({ id: item.id, query: q, mode: result.retrieval?.mode, hits: (result.matches ?? []).map(hit => ({
          file: hit.filename, from: hit.start_line, to: hit.end_line, chunk: hit.chunk,
        })) })
      }
    }
    save()
    async function runPair(item, index) {
      if (!compareGap && resumedIds.has(item.id)) return
      const offset = compareGap ? 0 : index % arms.length
      for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) {
        if (report.quotaBlocked) return
        if (compareGap && resumedRows.some(row => row.id === item.id && row.arm === arm)) continue
        if (compareGap && !offlineExcerpts && arm === 'B') {
          // When the policy does nothing, keep only the real baseline. A replayed tool-only
          // step cannot resume a provider's still-open reasoning loop.
          const baseline = report.results.find(row => row.id === item.id && row.arm === 'A')
          const visible = baseline.results.filter(r => baseline.steps[1]?.receivedResults.includes(r.id))
          const eligible = baseline.steps[1]?.tools.includes('knowledge_search')
            && gapSearch(item.question, baseline.steps[0].calls, visible)
          if (!eligible) {
            report.unchangedIds.push(item.id)
            save()
            continue
          }
          assert.ok(!resumedIds.has(item.id), 'Replay active pairs in one database with matching document IDs')
        }
        const { api, call } = host[arm], plan = plans[arm][index]
        const { sessionId, requestId } = plan
        const scoped = { sessionId }
        assert.equal((await call('session/create', { ...scoped, cwd: workspace })).sessionId, sessionId)
        if (usesKnowledge(arm)) {
          const query = new URLSearchParams({ session_id: sessionId })
          const binding = await api('memoryhub/session-binding?' + query, 'PUT', { new_library_name: 'RAG calibration' })
          assert.equal(binding.session_id, sessionId)
          query.set('request_id', requestId)
          const receipt = await api('memoryhub/prompt-library?' + query, 'PUT', { library_id: 'knowledge' })
          assert.deepEqual([receipt.session_id, receipt.request_id, receipt.library?.id], [sessionId, requestId, 'knowledge'])
        }
        const before = await call('session/state', scoped)
        const started = performance.now()
        const content = [{ type: 'text', text: plan.prompt }]
        if (plan.referenceKeyword) content.push({ type: 'text', text: knowledgeReferenceLabel + plan.referenceKeyword })
        await call('session/prompt', { ...scoped, requestId, mode: 'queue', content })
        let waited
        for (let attempt = 0; attempt < 5; attempt++) {
          waited = await call('session/wait', { ...scoped, afterSeq: before.cursor, maxMessages: 16, timeoutMs: 15000 })
          if (waited.reason !== 'timeout') break
        }
        const timedOut = currentHoldout && waited?.reason === 'timeout'
        if (timedOut) {
          await call('session/cancel', scoped)
          waited = await call('session/wait', { ...scoped, afterSeq: before.cursor, maxMessages: 16, timeoutMs: 15000 })
        }
        assert.equal(waited?.reason, 'idle')
        const elapsedMs = Math.round(performance.now() - started)
        const row = JSON.parse(readFileSync(join(directory, `observed-${arm}.json`), 'utf8'))[sessionId]
        if (timedOut) row.stop = 'session_timeout'
        if (!row.steps.length) throw new Error(`No allowed model request for ${arm}/${item.id}`)
        if (compareGap && offlineExcerpts) assert.ok(row.steps.every(step => !step.usage))
        if (compareGap && !offlineExcerpts && arm === 'B') {
          const baseline = report.results.find(other => other.id === item.id && other.arm === 'A')
          const first = turn => turn.steps[0].calls.map(call => {
            const result = turn.results.find(r => r.id === call.id)
            const receipt = JSON.parse(result.text)
            return [call.args, receipt.status, receipt.data?.matches?.map(hit => hit.citation_id)]
          })
          assert.deepEqual(first(row), first(baseline), 'Matched first searches must return the same evidence')
        }
        if (compareQueryHint) {
          assert.ok(row.steps.filter(step => step.tools.includes('knowledge_search')).every(step => step.queryHintApplied === (arm === 'B')))
        }
        if (compareDefinitionHint) {
          assert.ok(row.steps.filter(step => step.tools.includes('knowledge_search')).every(step => Boolean(step.definitionHintApplied) === (arm === 'B')))
        }
        if (compareFinalHint) {
          assert.ok(row.steps.every(step => Boolean(step.finalReplyHintApplied)
            === (arm === 'B' && step.tools.length === 0 && step.receivedResults.length > 0)))
        }
        if (lockBudget) {
          assert.ok(searchRequests.filter(search => search.id === item.id && search.arm === arm
            && (!(naturalEmptyReply || currentHoldout) || ![404, 422].includes(search.status))).length <= 2)
        }
        if (excerptPlan) {
          const actual = searchRequests.filter(search => search.id === item.id && search.arm === arm).map(search => [search.query,
            search.sourceProduct, search.sourceRelease, search.status]).sort()
          assert.deepEqual(actual, plan.excerptSearches.map(({ args, scope }) => [args.query,
            scope.source_product ?? null, scope.source_release ?? null, 200]).sort())
          assert.deepEqual(row.steps.map(step => step.calls.length), [...(plan.searchBatches ?? [2]), 0])
          assert.equal(row.providerResults?.length, 2)
          assert.ok(row.steps.slice(0, -1).every(step => step.usage == null) && (!offlineExcerpts || row.steps.at(-1).usage == null))
        }
        if (replayFinalization) {
          const expectsSupplement = plan.forceMarkers && arm === 'B'
          assert.equal(Boolean(row.supplemental), expectsSupplement, `${item.id}/${arm}: supplemental call expectation`)
          if (expectsSupplement) assert.equal(row.supplemental.finish, 'stop')
        }
        const sourceChecks = []
        if (usesKnowledge(arm)) {
          const cited = new Map(knowledgePassages(row).filter(hit => compareExcerptVariants || row.answer.includes(hit.citation_id))
            .map(hit => [hit.citation_id, hit]))
          for (const hit of cited.values()) {
            const source = await api('memoryhub/knowledge?' + new URLSearchParams({ action: 'source', id: hit.document_id,
              version: hit.version, chunk: hit.chunk }))
            if (hit.excerpt === true) matchesExcerpt(hit, source)
            sourceChecks.push({ id: hit.citation_id, file: hit.filename, from: hit.start_line, to: hit.end_line,
              verified: hit.excerpt === true || source.text === hit.text && source.is_current === true })
          }
        }
        report.results.push({ arm, knowledge: usesKnowledge(arm), elapsedMs, sourceChecks, ...row })
        save()
        console.log(`${item.id} ${arm}: ${row.end}, ${row.steps.length} native steps, ${row.results.length} tool results`)
        if (currentHoldout && accountQuota(row)) {
          report.complete = false
          report.quotaBlocked = { id: item.id, arm }
          save()
          return
        }
        if ((compareKnowledgePair || compareGap) && row.end === 'error') {
          report.complete = false
          report.runBlocked = { id: item.id, arm, code: row.failure?.code ?? 'model_error' }
          save()
          return
        }
        if (excerptPlan && row.end === 'error') throw new Error(`Excerpt trial stopped after ${item.id}/${arm}: ${row.failure?.code ?? 'model error'}`)
        if (naturalEmptyReply && row.end === 'error' && row.stop !== 'model_limit') {
          throw new Error(`Natural search trial stopped after ${item.id}/${arm}: ${row.failure?.code ?? 'model error'}`)
        }
      }
    }
    const jobs = cases.entries()
    async function work() {
      for (const [index, item] of jobs) {
        if (report.quotaBlocked || report.runBlocked) return
        await runPair(item, index)
      }
    }
    // Distinct sessions can run in parallel. Rotate the arm order across questions.
    const workers = compareOverall && !syntheticNotes ? 2 : 1
    const outcomes = await Promise.allSettled(Array.from({ length: workers }, work))
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
    if (report.quotaBlocked || report.runBlocked) return
    if (compareNativeSource && offlineExcerpts) {
      const [probe] = report.results
      assert.equal(probe.end, 'completed', JSON.stringify(probe.nativeCheck))
      assert.ok(probe.nativeCheck?.windows)
    }
    if (currentHoldout) { report.complete = true; save() }
  } finally {
    for (const { child, done } of processes.reverse()) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await done
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) if (existsSync(db + suffix)) rmSync(db + suffix)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[6]
  const offlineExcerpts = process.argv[5] === '--check'
    && [excerptMode, excerptDedupMode, excerptHoldoutMode, excerptCoverageMode, excerptNavigationMode, keywordNavigationMode, emptyReplyMode,
      productionEmptyReplyMode, singleTermEvidenceMode, nativeSourceMode, gapMode].includes(mode)
  if ([excerptDedupMode, excerptCoverageMode, excerptNavigationMode].includes(mode)) assert.ok(offlineExcerpts, 'The excerpt comparison uses the offline model substitute')
  if (!offlineExcerpts) assert.equal(process.argv[5], '--live', 'Explicit --live required for provider requests')
  assert.ok([undefined, '--compare-budget', '--compare-query-hint', '--validate-releases', '--compare-final-hint', '--compare-holdout', currentHoldoutMode, overallKnowledgeMode, tunedKnowledgeMode, definitionHintMode, exactDefinitionMode, exactDefinitionTransferMode, shortMethodGuardMode,
    '--compare-combined', '--validate-combined', '--validate-compatibility', '--validate-keyword-ranking', '--validate-native-finalization',
    '--validate-native-reference-finalization', excerptMode, excerptDedupMode, excerptHoldoutMode, excerptCoverageMode,
    excerptNavigationMode, keywordNavigationMode, emptyReplyMode, productionEmptyReplyMode, naturalEmptyReplyMode, singleTermEvidenceMode, nativeSourceMode, nativeSourceTreatmentMode, gapMode, coverageMode, syntaxMode].includes(mode))
  await run(process.argv[2], resolve(process.argv[3]), Number(process.argv[4]), mode, process.argv[7], offlineExcerpts, process.argv[8])
}
