import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import * as MemoryTools from '../plugins/memory-tools/src/index.ts'
import { knowledgePromptPrefix } from '../plugins/prompt-library-id.mjs'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { assessVectorAnswer, mixedVectorEvidenceSystem, passageHasExpectedQuote, prepareAutonomousVectorCases,
  prepareLiveVectorCases, prepareMixedVectorEvidence, preparePairedVectorEvidence, prepareVectorEvidence,
  vectorAutonomousSystem, vectorEvidenceSystem, vectorToolSystem } from './knowledge-vector-evidence.mjs'
import { openVectorToolProxy } from './knowledge-vector-tool-proxy.mjs'
import { assessConflictEvidence, assessConflictToolAnswer, conflictEvidenceSystem, conflictRewriteSystem, conflictToolSystem,
  prepareConflictEvidence, prepareConflictRewriteEvidence, prepareConflictToolEvidence,
  prepareKeywordCoverageEvidence } from './knowledge-conflict-evidence.mjs'

export const name = 'memoryhub-knowledge-query-rewrite-eval'
export const inject = ['agents', 'llm', 'tools', 'agentDefaultModel', 'systemPrompt', 'workingDirectory']

const fixture = JSON.parse(readFileSync(new URL('./knowledge-query-rewrite.json', import.meta.url), 'utf8'))
const expandedIds = ['paraphrase-retry', 'paraphrase-refund', 'paraphrase-storage', 'cross-dns', 'cross-invoice',
  'cross-access', 'negative-protocol', 'negative-dns', 'negative-order', 'negative-friday']
const crossLanguageIds = ['cross-invoice', 'cross-access', 'cross-dns', 'negative-protocol', 'negative-order']
const maxRequests = 4  // The cap applies to model steps. A step can dispatch parallel searches.
const system = 'Answer the question from Knowledge. Use the provided tool to look for evidence. '
  + 'If it is absent, say so. If present, answer with the exact supporting value from the passage and its citation ID. '
  + 'Reply in the question language and keep the answer brief.'
const publicKeywordAnswer = 'Use only the returned passages as evidence. Answer the question in Chinese. '
  + 'Return one JSON object with status ("supported" or "insufficient"), answer, and evidence. '
  + 'For a supported answer, evidence must contain citation_id and a verbatim quote directly supporting the answer. '
  + 'For insufficient evidence, return an empty evidence array and briefly explain what the passages do not establish.'
const publicKeywordFixed = 'Call knowledge_search exactly once using the supplied search_query unchanged. ' + publicKeywordAnswer
const publicKeywordAutonomous = 'Choose search terms from the question and call knowledge_search before answering. '
  + 'Use at most one search in each step. If the first result lacks direct evidence, you can try one more targeted search. '
  + 'Follow the tool guidance about translated searches. Then answer. ' + publicKeywordAnswer
const publicKeywordAnswerOnly = 'The search budget is exhausted. Answer now from the two previous search results. ' + publicKeywordAnswer
const finalizationSource = new URL('../../../evals/results/asterism-knowledge-public-keyword-auto-2026-11-15.json', import.meta.url)

function archivedSearchMatches(result, previous) {
  const stableMatches = matches => JSON.stringify(matches.map(({ document_id, citation_id, ...source }) => source))
  return result?.status === previous.status
    && result.data?.retrieval?.mode === previous.retrieval?.mode
    && result.data?.retrieval?.term === previous.retrieval?.term
    && stableMatches(result.data?.matches ?? []) === stableMatches(previous.matches)
}

function assessPublicKeyword(row, example, lookups, auto) {
  const hits = row.searches.flatMap(search => search.matches)
  const supported = (hit) => example.support && hit.filename === example.support.filename
    && hit.text.includes(example.support.passage)
  const supportingIds = [...new Set(hits.filter(supported).map(hit => hit.citation_id))]
  const matchesFormalRoute = row.searches.length > 0 && row.searches.every((search, index) => {
    const direct = lookups[index]
    return direct && search.status === (direct.matches.length ? 'ok' : 'empty')
      && search.retrieval?.mode === direct.retrieval.mode && search.retrieval?.term === direct.retrieval.term
      && JSON.stringify(search.matches) === JSON.stringify(direct.matches)
  })
  const [first] = row.searches
  const oneFixedSearch = row.searches.length === 1 && first.query === example.searchQuery && !first.translated
  let answer
  try { answer = JSON.parse(row.final.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch {}
  const evidence = Array.isArray(answer?.evidence) ? answer.evidence : null
  const groundedCitation = evidence?.some(item => hits.some(hit => item?.citation_id === hit.citation_id
    && supportingIds.includes(hit.citation_id) && typeof item.quote === 'string'
    && item.quote.includes(example.support.passage) && hit.text.includes(item.quote)
    && row.citationChecks.some(check => check.id === hit.citation_id && check.originalMatches))) ?? false
  const response = typeof answer?.answer === 'string' ? answer.answer : ''
  const expectedValue = example.answer === '一行' ? /(?:一|1)\s*行/.test(response)
    : auto && example.answer === 'COMMIT' ? /commit|提交/i.test(response)
    : auto && example.answer === '1000' ? /\b1[ ,]?000\b/.test(response)
    : Boolean(example.answer && response.toLowerCase().includes(example.answer.toLowerCase()))
  return { matchesFormalRoute, ...(!auto && { oneFixedSearch }), supportingIds, reportedStatus: answer?.status ?? null,
    correctAndCited: answer?.status === 'supported' && expectedValue && groundedCitation,
    declined: answer?.status === 'insufficient' && evidence?.length === 0 && response.trim().length > 0 }
}

export function apply(ctx: Context, config: { directory: string, backendUrl: string, expanded?: boolean, crossLanguage?: boolean,
  vectorEvidence?: boolean, completedEvidenceCase?: string, vectorTool?: boolean, liveVector?: boolean,
  autonomousVector?: boolean, pairedEvidence?: boolean, mixedEvidence?: boolean, conflictEvidence?: boolean,
  conflictTool?: boolean, conflictRewrite?: boolean, keywordCoverage?: boolean, liveKeywordCoverage?: boolean, sqliteScale?: boolean,
  sqliteConcurrent?: boolean, sqliteCombined?: boolean, conflictTopK?: number, completedDirectCases?: string[],
  completedToolArms?: { id: string, arm: string }[], publicKeyword?: 'off' | 'on', publicKeywordAuto?: boolean,
  publicKeywordFinalize?: boolean, publicKeywordFinalizationCase?: string }) {
  const publicCorpus = config.publicKeyword
    ? JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-public-keyword.json', import.meta.url), 'utf8')) : undefined
  const publicAuto = Boolean(publicCorpus && config.publicKeywordAuto)
  const publicSearchLimit = publicAuto ? 2 : 1
  const publicFinalize = publicAuto && config.publicKeywordFinalize === true
  const finalizationCaseId = config.publicKeywordFinalizationCase ?? 'unsupported-encryption-pages'
  const finalizationExample = publicFinalize ? publicCorpus.cases.find(row => row.id === finalizationCaseId) : undefined
  const previousRun = publicFinalize ? JSON.parse(readFileSync(finalizationSource, 'utf8'))[config.publicKeyword!] : undefined
  const priorCase = previousRun?.cases.find(row => row.id === finalizationCaseId)
  if (publicFinalize && (!finalizationExample || priorCase?.searches.length !== publicSearchLimit
    || !priorCase.searches.every(search => ['ok', 'empty'].includes(search.status))
    || (finalizationExample.answer === null ? priorCase.stopReason !== 'public-keyword-tool-cap'
      : !priorCase.completed || !priorCase.assessment?.correctAndCited))) {
    throw new Error('Expected two verified archived searches for the selected finalization case')
  }
  const autonomous = config.autonomousVector === true
  const rewrite = config.conflictRewrite === true
  const sqliteScale = config.sqliteScale === true
  const sqliteConcurrent = config.sqliteConcurrent === true
  const liveCoverage = config.liveKeywordCoverage === true || sqliteScale
  const coverage = config.keywordCoverage === true || liveCoverage
  const conflictTool = config.conflictTool === true || rewrite || coverage
  const conflictVector = conflictTool && !rewrite && !coverage
  const topK = config.conflictTopK ?? 1
  const vectorTrial = config.vectorTool === true || config.liveVector === true
  const toolTrial = conflictTool || vectorTrial
  const expanded = config.expanded || config.crossLanguage || config.vectorEvidence || config.pairedEvidence || config.mixedEvidence || vectorTrial
    ? JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-retrieval-expanded.json', import.meta.url), 'utf8')) : null
  const conflict = coverage ? prepareKeywordCoverageEvidence({ live: liveCoverage })
    : rewrite ? prepareConflictRewriteEvidence() : conflictTool ? prepareConflictToolEvidence(topK)
    : config.conflictEvidence ? prepareConflictEvidence() : undefined
  const evidence = config.mixedEvidence ? prepareMixedVectorEvidence(expanded) : config.pairedEvidence ? preparePairedVectorEvidence(expanded)
    : autonomous ? prepareAutonomousVectorCases() : config.liveVector ? prepareLiveVectorCases()
    : config.vectorEvidence || vectorTrial ? prepareVectorEvidence(expanded) : undefined
  const directEvidence = (conflict || evidence) && !toolTrial
  const cases = (publicFinalize ? [finalizationExample] : publicCorpus?.cases)
    ?? (expanded ? (evidence ? evidence.cases.filter(row => row.id !== config.completedEvidenceCase
    && !config.completedDirectCases?.includes(row.id))
    : (config.crossLanguage ? crossLanguageIds : expandedIds).map(id => ({ id }))).map(row => {
    const { id } = row
    const entry = expanded.cases.find(item => item.id === ('questionId' in row ? row.questionId : id))
    if (!entry) throw new Error(`Missing expanded fixture case: ${id}`)
    return { id, question: entry.query, answer: entry.target?.[2] ?? null }
  }) : conflict ? conflict.cases.filter(row => !config.completedDirectCases?.includes(row.id)) : fixture.cases)
  const arms = config.liveVector && !autonomous ? ['vector_top1'] : ['lexical', 'vector_top1']
  const candidates = vectorTrial ? cases.flatMap(example => arms.map(arm => ({ ...example, arm }))) : cases
  const runs = toolTrial ? candidates
    .filter(row => !config.completedToolArms?.some(done => row.id === done.id && row.arm === done.arm)) : cases
  const pairs = [[0, 1], [0, 2], [1, 2]]
  const batches = sqliteConcurrent ? Array.from({ length: 5 }, (_, index) => {
    const batch = (members, concurrent, pair) => members.map(i => ({
      ...runs[i], attempt: index + 1, warmup: index === 0, forcedDelayMs: 0, concurrent, pair,
    }))
    return [batch([0], false, null), batch([1], false, null), batch([2], false, null),
      ...pairs.map((members, pair) => batch(members, true, pair))]
  }).flat() : sqliteScale ? [
    ...Array.from({ length: 11 }, (_, index) =>
      runs.map(example => [{ ...example, attempt: index + 1, warmup: index === 0, forcedDelayMs: 0 }])).flat(),
    [{ ...runs[0], attempt: 12, warmup: false, forcedDelayMs: 4500 }],
  ] : runs.map(example => [example])
  let proxy: Awaited<ReturnType<typeof openVectorToolProxy>> | undefined
  ctx.provide('memoryhubLibraryBackend', () => proxy?.url ?? config.backendUrl)
  const stop = new AbortController()
  const requestLimit = publicCorpus ? publicSearchLimit + 1 : autonomous || rewrite ? 3 : toolTrial ? 2 : directEvidence ? 1 : maxRequests
  const report: any = { state: 'running', route: null, maxRequests: requestLimit,
    maximumTotalRequests: batches.reduce((count, batch) => count + batch.length, 0) * requestLimit,
    callsStarted: 0, blockedCalls: 0, cases: [], ...((conflict || evidence) && { evidence: (conflict || evidence)?.provenance }),
    ...(autonomous && { queryPolicy: 'agent-selected', maxToolSearches: 2 }),
    ...(rewrite && { queryPolicy: 'agent-rewrite-after-empty', maxToolSearches: 2 }),
    ...(sqliteScale && { externalCalls: 0, modelSubstitute: true, toolTimeoutMs: 4000 }),
    ...(sqliteConcurrent && { concurrency: 2, warmupRounds: 1, measuredRounds: 4 }),
    ...(config.sqliteCombined && { keywordStrategy: 'combined-sqlite' }),
    ...(publicCorpus && { keywordArm: config.publicKeyword, corpusSource: publicCorpus.source,
      queryPolicy: publicFinalize ? 'archived-query-replay' : publicAuto ? 'agent-selected' : 'fixed', maxToolSearches: publicSearchLimit }),
    ...(publicFinalize && { maxExternalRequests: publicSearchLimit + 1, answerAfterBudget: true, finalizationCaseId }),
    ...(toolTrial && { comparison: sqliteScale ? ['offline_keyword_coverage', 'keyword_sqlite_scale']
      : liveCoverage ? ['offline_keyword_coverage', 'keyword_coverage_live']
      : coverage ? ['archived_agent_rewrite', 'keyword_coverage']
      : rewrite ? ['archived_manual_rewrite', 'keyword_rewrite'] : topK === 2 ? ['archived_vector_top1', 'vector_top2']
      : config.liveVector && !autonomous ? ['archived_lexical', 'runtime_vector_top1'] : arms }) }
  const save = () => atomicJson(join(config.directory, 'report.json'), JSON.parse(JSON.stringify(report)))
  const saveDuringCase = () => { if (!sqliteConcurrent) save() }
  const activeCases = new Map<string, any>()
  const finalizationEvidence = new Map<string, Map<string, string>>()
  ctx.on('llm/stream', async function* (options, next) {
    const active = activeCases.get(options.sessionId)
    if (!active || !isAgentLoopRequest(options) || options.purpose !== undefined) {
      report.blockedCalls++
      saveDuringCase()
      throw new Error('Evaluation auxiliary request guard')
    }
    if (active.requests.length >= requestLimit || active.stopReason) {
      report.blockedCalls++
      if (active.requests.length >= requestLimit) active.stopReason = 'request-cap'
      saveDuringCase()
      throw new Error('Evaluation model request guard')
    }
    if (publicCorpus && (!options.messages.some(message => message.role === 'user'
      && message.content.some(block => block.type === 'text' && block.text === active.evidenceInput))
      || options.messages.filter(message => message.role === 'tool').length !== active.requests.length)) {
      active.stopReason = 'public-keyword-context-guard'
      throw new Error('Expected the original prompt and exactly one tool result per preceding step')
    }
    const guidedSearch = publicFinalize && active.requests.length < publicSearchLimit
    if (publicFinalize && !guidedSearch) {
      const expected = finalizationEvidence.get(options.sessionId)
      const returned = options.messages.filter(message => message.role === 'tool')
      active.finalization = {
        tools: options.tools?.map(tool => tool.name) ?? [],
        priorResults: returned.length,
        evidencePreserved: expected?.size === publicSearchLimit
          && returned.every(message => expected.get(message.toolCallId) === JSON.stringify(message.content)),
        archivedSearchesReproduced: returned.every((message, index) => {
          const content = message.content.find(block => block.type === 'text')
          try {
            return content?.type === 'text' && archivedSearchMatches(JSON.parse(content.text), priorCase.searches[index])
          } catch { return false }
        }),
        answerPromptPresent: options.messages.some(message => message.role === 'system'
          && message.content.some(block => block.type === 'text' && block.text === publicKeywordAnswerOnly)),
      }
      const check = active.finalization
      if (check.tools.length || !check.evidencePreserved || !check.archivedSearchesReproduced || !check.answerPromptPresent) {
        active.stopReason = 'public-keyword-finalization-guard'
        throw new Error('The answer request must have both original results and no tools')
      }
    }
    if (directEvidence) {
      if (options.tools?.length || !options.messages.some(message => message.role === 'user'
        && message.content.some(block => block.type === 'text' && block.text === active.evidenceInput))) {
        active.stopReason = 'evidence-request-guard'
        saveDuringCase()
        throw new Error('Direct evidence request was not isolated')
      }
    }
    let candidateVisible: boolean | undefined
    if (toolTrial) {
      const fromTools = options.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content))
      const marked = /vector_candidate/g
      const count = options.messages.reduce((total, message) => total + (JSON.stringify(message.content).match(marked)?.length ?? 0), 0)
      const candidateIds: string[] = autonomous
        ? active.toolProbes.filter(probe => probe.injected).map(probe => probe.candidate.citation_id)
        : topK === 2 ? (active.toolProbe?.candidates ?? []).map(passage => passage.citation_id)
        : active.requests.length === 1 && (config.liveVector || conflictTool ? active.toolProbe?.injected === true : active.arm === 'vector_top1')
          ? [active.passage.citation_id] : []
      candidateVisible = count > 0
      if (count !== candidateIds.length || !candidateIds.every(id => fromTools.some(content => content.includes('vector_candidate') && content.includes(id)))
        || !options.messages.some(message => message.role === 'user'
          && message.content.some(block => block.type === 'text' && block.text === active.evidenceInput))) {
        active.stopReason = 'vector-tool-request-guard'
        saveDuringCase()
        throw new Error('Candidate did not arrive exclusively through the tool result')
      }
    }
    let visibleClauses: number | undefined
    if (conflictTool) {
      const matches = (message: typeof options.messages[number], passage) => {
        const content = JSON.stringify(message.content)
        return content.includes(passage.citation_id) && content.includes(passage.expectedQuote)
      }
      visibleClauses = active.passages.filter(passage => options.messages.some(message => message.role === 'tool' && matches(message, passage))).length
      const expected = active.requests.length === 0 ? 0 : active.arm === 'lexical' ? active.directMatches
        : rewrite ? active.passages.filter(passage => active.toolProbes.some(probe => probe.citations?.includes(passage.citation_id))).length
        : coverage ? active.passages.filter(passage => active.toolProbe?.coverageCitations?.includes(passage.citation_id)).length
        : active.passages.filter(passage => (topK === 2 ? active.toolProbe?.candidates ?? [] : [active.passage])
          .some(candidate => candidate?.citation_id === passage.citation_id)).length
      if ((!sqliteScale && visibleClauses !== expected) || (sqliteScale && visibleClauses > expected)
        || active.passages.some(passage => options.messages.some(
        message => message.role !== 'tool' && matches(message, passage)))) {
        active.stopReason = 'conflict-clause-context-guard'
        saveDuringCase()
        throw new Error('Conflict clauses did not arrive exclusively through the tool result')
      }
    }
    const row = { finish: null as string | null, usage: null as unknown }
    if (toolTrial) Object.assign(row, { candidateVisible })
    if (conflictTool) Object.assign(row, { visibleClauses })
    if (publicFinalize) Object.assign(row, { source: guidedSearch ? 'guided-search' : 'answer-only' })
    active.requests.push(row)
    report.callsStarted++
    saveDuringCase()
    try {
      if (sqliteScale) {
        if (active.requests.length === 1) {
          if (!options.tools?.some(tool => tool.name === 'knowledge_search')) throw new Error('Knowledge tool missing from the real Agent invocation')
          if (active.startTogether) await active.startTogether()
          const block = { type: 'tool-call', id: 'keyword-scale-search', name: 'knowledge_search',
            arguments: JSON.stringify({ query: active.searchQuery }) } as const
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index: 0, block }
          row.finish = 'tool-calls'
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else {
          row.finish = 'stop'
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
        return
      }
      let publicCalls = 0
      for await (const chunk of next()) {
        if (publicCorpus && chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          if (++publicCalls > 1 || active.requests.length > publicSearchLimit) {
            active.stopReason = 'public-keyword-tool-cap'
            throw new Error('Exceeded the tool search budget')
          }
          if (guidedSearch) {
            const expected = priorCase.searches[active.requests.length - 1]
            const args = JSON.parse(chunk.block.arguments)
            if (chunk.block.name !== 'knowledge_search' || args.query !== expected.query
              || (args.cross_language === true) !== expected.translated) {
              active.stopReason = 'public-keyword-query-drift'
              throw new Error('Expected the archived query on this step')
            }
          }
        }
        if (chunk.type === 'finish') row.finish = chunk.reason.kind
        if (chunk.type === 'usage') row.usage = chunk.usage
        yield chunk
      }
    } finally { saveDuringCase() }
  })

  async function api(path: string, options?: RequestInit, timeoutMs = 5000) {
    const response = await fetch(new URL(path, config.backendUrl), { ...options, redirect: 'error',
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]) })
    if (!response.ok) { await response.body?.cancel(); throw new Error(`local-api-${response.status}`) }
    return response.json()
  }

  async function readCurrentPassage(documents: Map<string, any>, hit, caseId: string) {
    const document = documents.get(hit.filename)
    if (!document || document.current_version !== hit.version) throw new Error(`Candidate version drift: ${caseId}`)
    const passage = await api(`/knowledge/sources/${document.id}/${hit.version}/${hit.chunk}`)
    if (!passage.is_current || passage.filename !== hit.filename || passage.section !== hit.section
      || passage.version !== hit.version || passage.chunk !== hit.chunk) throw new Error(`Candidate drift: ${caseId}`)
    return { ...passage, cosine: hit.cosine }
  }

  async function run() {
    writeFileSync(join(config.directory, 'started.json'), '{}', { flag: 'wx' })
    save()
    try {
      const route = ctx.agentDefaultModel.currentSelection()
      if (!route?.provider || !route.model) throw new Error('no-configured-dsh-model')
      report.route = { provider: route.provider, model: route.model }
      if (publicFinalize && (previousRun.route.provider !== route.provider || previousRun.route.model !== route.model)) {
        throw new Error('Public Knowledge model changed since the archived run')
      }
      if ((topK === 2 || (coverage && !sqliteScale)) && JSON.stringify(report.route) !== JSON.stringify(conflict?.baselineRoute)) {
        throw new Error('baseline-model-drift')
      }
      if (toolTrial) proxy = await openVectorToolProxy(config.backendUrl, sessionId => activeCases.get(sessionId), {
        live: config.liveVector || conflictVector, maxSearches: autonomous || rewrite ? report.maxToolSearches : 1,
        topK, rewrite,
      })
      if (!directEvidence) await ctx.plugin(MemoryTools, { sessionLibraries: true }).await()
      const documents = new Map()
      for (const [filename, content] of Object.entries(publicCorpus?.documents ?? conflict?.documents ?? expanded?.documents ?? fixture.documents)) {
        const old = conflict?.old_versions?.[filename] ?? expanded?.old_versions[filename]
        const params = new URLSearchParams({ filename })
        if (typeof old === 'string') {
          const version = await api('/knowledge/documents?' + params, { method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' }, body: old })
          params.set('document_id', version.id)
          params.set('expected_version', String(version.current_version))
        }
        const document = await api('/knowledge/documents?' + params, { method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' }, body: String(content) })
        documents.set(filename, document)
      }
      if (config.liveVector || conflictVector) {
        report.vectorIndex = await api('/__knowledge_vector_eval/prepare', { method: 'POST' }, 20000)
      }
      if (publicCorpus || rewrite || coverage) {
        report.corpus = { documents: documents.size, currentPassages: [...documents.values()]
          .reduce((total, item) => total + item.chunk_count, 0) }
        if (!publicCorpus && report.corpus.currentPassages !== conflict?.provenance.currentPassages) throw new Error('rewrite-corpus-drift')
      }
      if (sqliteScale) {
        const sized = await api('/__knowledge_keyword_eval/prepare-scale', { method: 'POST' }, 180000)
        if (sized.current_passages !== 30000) throw new Error('unexpected-scale-corpus')
        report.corpus = { documents: sized.documents, currentPassages: sized.current_passages }
        if (config.sqliteCombined) {
          if (!sized.parity?.queries) throw new Error('missing-keyword-parity')
          report.parity = sized.parity
        }
        save()
      }
      if (topK === 2 && report.vectorIndex?.model_key !== conflict?.baselineEncoder) throw new Error('top-1-baseline-encoder-drift')
      const library = directEvidence ? null : await api('/libraries', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'custom', name: 'Knowledge evaluation' }) })
      async function runCase(example, startTogether?: () => Promise<void>) {
        stop.signal.throwIfAborted()
        const sessionId = randomUUID(), requestId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
        const row: any = { id: example.id, sessionId, requestId, arm: example.arm,
          requests: [], searches: [], final: '', citationChecks: [], stopReason: null }
        const publicLookups = []
        const promptPath = `/knowledge/sessions/${sessionId}/prompts/${requestId}`
        const formalSearch = (q: string) => api(promptPath + '/search?' + new URLSearchParams({ q, fallback: 'true' }))
        if (sqliteScale) Object.assign(row, { attempt: example.attempt, warmup: example.warmup, forcedDelayMs: example.forcedDelayMs })
        if (sqliteConcurrent) Object.assign(row, { concurrent: example.concurrent, pair: example.pair, startTogether })
        let input = example.question
        const evidenceCase = evidence?.cases.find(caseRow => caseRow.id === example.id)
        const conflictCase = conflict?.cases.find(caseRow => caseRow.id === example.id)
        if (publicCorpus) {
          row.question = example.question
          row.expectedAnswer = example.answer
          if (!publicAuto) {
            row.searchQuery = example.searchQuery
            input = JSON.stringify({ question: example.question, search_query: example.searchQuery })
          }
          row.evidenceInput = input
        } else if (conflictCase) {
          row.arm = sqliteScale ? 'keyword_sqlite_scale' : conflictCase.arm
          row.question = example.question
          row.questionId = conflictCase.questionId
          row.expectedStatus = conflictCase.expectedStatus
          if ('firstCandidate' in conflictCase) row.baselineFirstCandidate = conflictCase.firstCandidate
          row.passages = []
          for (const hit of conflictCase.hits) {
            const passage = await readCurrentPassage(documents, hit, example.id)
            if (!passage.text.split('\n').includes(hit.quote)) throw new Error(`Unexpected clause: ${hit.filename}`)
            row.passages.push({ ...passage, expectedQuote: hit.quote })
          }
          if ('coverageHits' in conflictCase) {
            const expected = []
            for (const hit of conflictCase.coverageHits) {
              const passage = await readCurrentPassage(documents, hit, example.id)
              if (passage.text !== hit.text) throw new Error(`Archived coverage text drift: ${hit.filename}`)
              expected.push(passage)
            }
            if (liveCoverage) row.expectedOfflineCitations = expected.map(passage => passage.citation_id)
            else row.coveragePassages = expected
          }
          if (conflictTool) {
            row.searchQuery = conflictCase.searchQuery
            if (rewrite) row.toolProbes = []
            input = JSON.stringify({ question: example.question, search_query: row.searchQuery })
          } else {
            input = JSON.stringify({ question: example.question,
              passages: row.passages.map(({ text, citation_id }) => ({ text, citation_id })) })
          }
          row.evidenceInput = input
        } else if (evidenceCase) {
          if ('hit' in evidenceCase) {
            row.passage = await readCurrentPassage(documents, evidenceCase.hit, example.id)
          }
          if ('expectSupported' in evidenceCase) {
            row.questionId = evidenceCase.questionId
            row.question = example.question
            row.expectSupported = evidenceCase.expectSupported
          }
          if ('hits' in evidenceCase) {
            row.passages = []
            for (const hit of evidenceCase.hits) {
              const passage = await readCurrentPassage(documents, hit, example.id)
              if (passageHasExpectedQuote(row.questionId, passage) !== hit.expectedQuote) {
                throw new Error(`Unexpected supporting quote: ${example.id}/${hit.sourceRef}`)
              }
              row.passages.push({ ...passage, expectedQuote: hit.expectedQuote, retrieval: hit.retrieval, sourceRef: hit.sourceRef })
            }
            input = JSON.stringify({ question: example.question,
              passages: row.passages.map(({ text, citation_id }) => ({ text, citation_id })) })
          } else if (autonomous) {
            row.toolProbes = []
          } else if ('searchQuery' in evidenceCase) {
            if ('expectSupported' in evidenceCase && passageHasExpectedQuote(row.questionId, row.passage) !== row.expectSupported) {
              throw new Error(`Unexpected supporting quote: ${example.id}`)
            }
            row.searchQuery = evidenceCase.searchQuery
            input = JSON.stringify(toolTrial ? { question: example.question, search_query: evidenceCase.searchQuery }
              : { question: example.question, passage: row.passage.text, citation_id: row.passage.citation_id })
          }
          row.evidenceInput = input
        }
        if (!directEvidence) {
          await api(`/session-library-bindings/${sessionId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspace_root: config.directory, library_id: library.id }) })
          await api(promptPath, { method: 'PUT' })
          if (publicCorpus) {
            if (!publicAuto) {
              const direct = await formalSearch(row.searchQuery)
              publicLookups.push(direct)
              row.directMode = direct.retrieval.mode
            }
          } else if (!sqliteScale) {
            const direct = await fetch(new URL(promptPath + '/search?' + new URLSearchParams(conflictTool
              ? { q: row.searchQuery, fallback: 'true' } : { q: example.question }), config.backendUrl),
              { redirect: 'error', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]) })
            const directData = await direct.json()
            if (!direct.ok && (direct.status !== 422 || directData.detail !== 'Enter at most 12 space-separated search terms.')) {
              throw new Error(`direct-search-${direct.status}`)
            }
            row.directStatus = direct.status
            row.directMatches = directData.matches?.length ?? 0
            if (conflictTool) {
              const keywordArm = row.arm === 'lexical'
              const clauseIds = new Set(row.passages.map(passage => passage.citation_id))
              if (!direct.ok || (coverage ? !['empty', 'single_term'].includes(directData.retrieval?.mode)
                : keywordArm ? directData.retrieval?.mode !== 'exact'
                || row.directMatches !== clauseIds.size || directData.matches.some(hit => !clauseIds.has(hit.citation_id))
                : directData.retrieval?.mode !== 'empty' || row.directMatches !== 0)) throw new Error('conflict-tool-keyword-preflight')
            }
          }
        }
        report.cases.push(row)
        activeCases.set(sessionId, row)
        saveDuringCase()
        const settled = new Map<string, string>()
        let answerOnly = false
        const finalizationPrompt = () => {
          if (answerOnly) return publicKeywordAnswerOnly
          const { query, translated } = priorCase.searches[settled.size]
          return 'Call knowledge_search exactly once with the following JSON arguments. Copy them unchanged and do not answer yet. '
            + JSON.stringify({ query, cross_language: translated })
        }
        const handle = await ctx.agents.create({ sessionId: sessionId as any, meta: { cwd: config.directory }, signal: stop.signal,
          agentOptions: { ...route, maxTokens: 640 }, setup: async agent => {
            agent.tools.restrict({ allow: directEvidence ? [] : ['knowledge_search'] })
            await agent.plugin(Native).await()
            agent.systemPrompt.section({ name, order: 0, complete: true, interpolate: false,
              text: publicFinalize ? finalizationPrompt
                : publicCorpus ? (publicAuto ? publicKeywordAutonomous : publicKeywordFixed)
                : rewrite ? conflictRewriteSystem : conflictTool ? conflictToolSystem : conflict ? conflictEvidenceSystem : config.mixedEvidence ? mixedVectorEvidenceSystem
                : autonomous ? vectorAutonomousSystem : toolTrial ? vectorToolSystem : directEvidence ? vectorEvidenceSystem : system })
            agent.systemPrompt.suppressRuntimeContext()
          } })
        if (publicFinalize) finalizationEvidence.set(sessionId, settled)
        const pending = new Set<string>()
        const stopObserving = publicFinalize ? ctx.on('session/event', (session, event) => {
          if (session.id !== sessionId) return
          if (event.type === 'tool/call' && event.data.name === 'knowledge_search') pending.add(event.data.callId)
          if (event.type !== 'tool/result' || !pending.delete(event.data.message.toolCallId)) return
          settled.set(event.data.message.toolCallId, JSON.stringify(event.data.message.content))
          if (settled.size === publicSearchLimit) {
            // Native tool resolution precedes pre-step. Close the scope as the second result commits.
            handle.agent.ctx.tools.restrict({ allow: [] })
            answerOnly = true
          }
        }) : undefined
        const timer = setTimeout(() => {
          row.stopReason = 'case-deadline'
          handle.agent.cancel({ kind: 'hook', reason: 'Evaluation case deadline' })
        }, autonomous || rewrite || publicAuto ? 50000 : 30000)
        try {
          handle.agent.followup(createUserMessage({ source: { kind: 'user', rpcId: requestId },
            content: [{ type: 'text', text: input }] }))
          await handle.agent.whenIdle()
          const calls = new Map()
          for (const event of handle.agent.session.snapshotEvents()) {
            if (event.type === 'tool/call' && event.data.name === 'knowledge_search') {
              try { calls.set(event.data.callId, { ...JSON.parse(event.data.arguments), time: event.time }) } catch {}
            } else if (event.type === 'tool/result') {
              const message = event.data.message
              const args = calls.get(message.toolCallId)
              if (typeof args?.query !== 'string') continue
              if (sqliteScale) row.toolLatencyMs = event.time - args.time
              const content = message.content.find(block => block.type === 'text')
              let output: any
              try { output = content?.type === 'text' ? JSON.parse(content.text) : null } catch {}
              row.searches.push({ query: args.query, translated: args.cross_language === true, status: output?.status,
                crossLanguage: output?.data?.cross_language, retrieval: output?.data?.retrieval, matches: output?.data?.matches ?? [] })
            } else if (event.type === 'assistant/message') {
              const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
              if (text.trim()) row.final = text
            }
          }
          for (const search of row.searches) {
            for (const match of search.matches) {
              if (!row.final.includes(match.citation_id) || row.citationChecks.some(check => check.id === match.citation_id)) continue
              const source = await api(`/knowledge/sources/${match.document_id}/${match.version}/${match.chunk}`)
              row.citationChecks.push({ id: source.citation_id, filename: source.filename, section: source.section,
                originalMatches: source.text === match.text && source.is_current === true, answerPresent: !!example.answer && source.text.includes(example.answer) })
            }
          }
          if (publicCorpus) {
            if (publicAuto) for (const search of row.searches) {
              publicLookups.push(['ok', 'empty'].includes(search.status) ? await formalSearch(search.query) : null)
            }
            row.assessment = assessPublicKeyword(row, example, publicLookups, publicAuto)
            const finishes = row.requests.map(request => request.finish)
            row.completed = row.searches.length <= publicSearchLimit && finishes.at(-1) === 'stop'
              && finishes.slice(0, -1).every(finish => finish === 'tool-calls') && finishes.length === row.searches.length + 1
              && !row.stopReason && row.assessment.matchesFormalRoute && (publicAuto || row.assessment.oneFixedSearch)
              && (!publicFinalize || row.searches.length === publicSearchLimit && row.finalization?.evidencePreserved)
            delete row.evidenceInput
          } else if (sqliteScale) {
            const tool = row.searches[0]
            const ids = tool?.matches.map(hit => hit.citation_id)
            row.rankingMatchedOffline = ids?.length === row.expectedOfflineCitations.length
              && ids.every((id, index) => row.expectedOfflineCitations[index] === id
                && tool.matches[index].is_current && row.toolProbe?.coverageCitations?.[index] === id)
            row.completed = row.requests.map(request => request.finish).join('/') === 'tool-calls/stop'
              && !row.stopReason && row.searches.length === 1 && tool.query === row.searchQuery && Number.isFinite(row.toolLatencyMs)
            delete row.evidenceInput
          } else if (conflictCase) {
            row.assessment = conflictTool ? assessConflictToolAnswer(row.final, conflictCase.expectedStatus, row.passages,
              row.searches.flatMap(search => search.matches)) : assessConflictEvidence(row.final, conflictCase.expectedStatus, row.passages)
            delete row.evidenceInput
          } else if (evidenceCase) {
            const sources = autonomous ? row.searches.flatMap(search => search.matches) : (row.passages ?? row.passage)
            row.assessment = autonomous && !row.searches.some(search => ['ok', 'empty'].includes(search.status))
              ? { passed: false, reason: 'no-successful-knowledge-search' }
              : assessVectorAnswer(row.questionId ?? evidenceCase.id, row.final, sources,
                row.expectSupported === false || (toolTrial && !autonomous && row.arm === 'lexical'))
            delete row.evidenceInput
          }
          if (autonomous && row.requests.at(-1)?.finish === 'stop' && !row.stopReason) row.completed = true
          if (sqliteScale) {
            row.outcome = row.searches[0]?.status
          } else if (rewrite) {
            const [original, retry] = row.searches
            row.completed = row.requests.at(-1)?.finish === 'stop' && !row.stopReason
            row.rewriteFollowed = row.requests.map(request => request.finish).join('/') === 'tool-calls/tool-calls/stop'
              && row.searches.length === 2 && original.query === row.searchQuery && original.status === 'empty'
              && !original.translated && ['ok', 'empty'].includes(retry.status) && !retry.translated
              && row.toolProbes.length === 2 && row.toolProbes[1].query === retry.query && row.toolProbes[1].httpStatus === 200
            if (!row.rewriteFollowed) row.assessment = { ...row.assessment, passed: false, reason: 'rewrite-protocol-not-followed' }
          } else if (coverage) {
            const tool = row.searches[0]
            const delivered = row.toolProbe?.coverageCitations
            if (liveCoverage) row.rankingMatchedOffline = delivered?.length === row.expectedOfflineCitations.length
              && delivered.every((id, index) => row.expectedOfflineCitations[index] === id)
            row.completed = row.requests.map(request => request.finish).join('/') === 'tool-calls/stop'
              && !row.stopReason && row.searches.length === 1 && tool.status === 'ok' && tool.query === row.searchQuery
              && !tool.translated && delivered?.length === 3
              && delivered.every((id, index) => tool.matches[index]?.citation_id === id)
          } else if (conflictTool) {
            const injected = row.arm !== 'lexical'
            const first = row.toolProbe?.candidates?.[0]
            const baseline = row.baselineFirstCandidate
            if (topK === 2) {
              row.baselineFirstMatched = !!first && ['filename', 'section', 'version', 'chunk', 'text', 'cosine']
                .every(key => first[key] === baseline[key])
            }
            row.completed = row.requests.length === 2 && row.requests[0].finish === 'tool-calls' && row.requests[1].finish === 'stop'
              && !row.stopReason && row.searches.length === 1 && row.toolProbe?.httpStatus === 200 && row.searches[0].status === 'ok'
              && row.searches[0].query === row.searchQuery && row.toolProbe.lexicalMatches === row.directMatches
              && row.toolProbe.injected === injected
              && row.searches[0].matches.length === (injected ? topK : row.directMatches)
              && (topK === 1 || row.baselineFirstMatched)
          }
        } finally {
          clearTimeout(timer)
          stopObserving?.()
          finalizationEvidence.delete(sessionId)
          await handle.dispose()
          activeCases.delete(sessionId)
          saveDuringCase()
        }
        console.info('[knowledge-query-eval]', row.id, row.arm ?? '', row.requests.length, row.searches.length, row.stopReason ?? 'done')
        if (autonomous && !row.completed && row.stopReason !== 'request-cap') throw new Error('autonomous-tool-chain-interrupted')
        if (publicCorpus && !publicAuto && !row.completed) throw new Error('public-keyword-tool-chain-incomplete')
        if (publicFinalize && !row.completed) throw new Error('public-keyword-finalization-incomplete')
        if (conflictTool && !row.completed) throw new Error('conflict-tool-chain-incomplete')
        if (vectorTrial && !autonomous && (row.requests.length !== 2 || row.requests[0].finish !== 'tool-calls' || row.requests[1].finish !== 'stop'
          || row.stopReason || row.searches.length !== 1 || row.toolProbe?.lexicalMatches !== 0
          || row.toolProbe?.httpStatus !== 200 || (config.liveVector
            ? row.toolProbe?.vectorStatus !== 200 || row.searches[0]?.matches.length !== Number(row.toolProbe?.injected === true)
            : row.toolProbe?.injected !== (row.arm === 'vector_top1')))) throw new Error('vector-tool-chain-incomplete')
        if (!autonomous && !publicAuto && (directEvidence ? row.requests.length !== 1 || row.requests[0].finish !== 'stop' || row.stopReason
          : row.requests.some(request => !['stop', 'tool-calls'].includes(request.finish)))) throw new Error('model-request-interrupted')
        return row
      }
      for (const batch of batches) {
        let startTogether
        if (batch.length === 2) {
          const { promise, resolve, reject } = Promise.withResolvers<void>()
          // Both agents reach their first model entry before either emits its tool call.
          let ready = 0
          const deadline = setTimeout(() => reject(new Error('Concurrent dispatch did not rendezvous')), 10000)
          startTogether = async () => {
            if (++ready === batch.length) { clearTimeout(deadline); resolve() }
            await promise
          }
          void promise.catch(() => clearTimeout(deadline))
        }
        const tasks = await Promise.allSettled(batch.map(example => runCase(example, startTogether)))
        if (sqliteScale) {
          await proxy?.drainScaleSearches()
          save()
        }
        if (batch.length === 2) {
          const probes = tasks.map(task => task.status === 'fulfilled' ? task.value.toolProbe : undefined)
          const [left, right] = probes
          if (!left || !right || ![left, right].every(probe =>
            Number.isFinite(probe.startedAtMs) && Number.isFinite(probe.finishedAtMs))
            || Math.max(left.startedAtMs, right.startedAtMs) >= Math.min(left.finishedAtMs, right.finishedAtMs)) {
            throw new Error('Concurrent tool requests did not overlap')
          }
        }
        for (const task of tasks) if (task.status === 'rejected') throw task.reason
      }
      report.state = 'complete'
    } catch (error) { report.state = 'failed'; report.failure = error.message }
    finally { proxy?.close(); save() }
  }
  const marker = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute.json'))) return
    clearInterval(marker)
    void run()
  }, 100)
  marker.unref()
  ctx.effect(() => () => { clearInterval(marker); stop.abort() })
}
