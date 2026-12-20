import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { KNOWLEDGE_SEARCH_LIMIT_NOTE } from '../plugins/memory-tools/src/client.ts'
import { knowledgePromptPrefix } from '../plugins/prompt-library-id.mjs'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { RESERVE_FOLLOWUP_DESCRIPTION } from './knowledge-dependent-search.mjs'

export const name = 'asterism-knowledge-budget-live'
export const inject = ['agents', 'llm', 'tools', 'systemPrompt']

const fixture = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-public-keyword.json', import.meta.url), 'utf8'))
const archived = JSON.parse(readFileSync(new URL('../../../evals/results/asterism-knowledge-public-keyword-auto-2026-11-15.json', import.meta.url), 'utf8')).off
const synthesis = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-synthesis.json', import.meta.url), 'utf8'))
const holdout = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-holdout.json', import.meta.url), 'utf8'))
const followup = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-followup.json', import.meta.url), 'utf8'))
const linkedFixture = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-linked.json', import.meta.url), 'utf8'))
const identifierFixture = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-identifier.json', import.meta.url), 'utf8'))
const reservationMixed = JSON.parse(readFileSync(new URL('../../../evals/cases/knowledge-budget-reservation-mixed.json', import.meta.url), 'utf8'))
const queryHintCases = ['wal-concurrency-and-manual-checkpoint', 'wal-threshold-and-cloud-retention']
const querySelectionHint = 'For keyword searches, use the source documents’ language (English in this library). '
  + 'Prefer exact spellings of relevant commands, APIs, or configuration names when you know them. '
const followupHint = 'Call knowledge_search once first. Read that result before deciding whether a second search is needed. '
  + 'If an answer item still lacks direct evidence, use the remaining search to target the missing evidence. '
  + 'Do not send both searches in the same step. '
const identifierHint = 'When a search result gives a unique identifier for a referenced record, '
  + 'use the identifier alone as the next search query for that record. '
const identifierReservationHint = 'If the requested detail depends on an identifier you have not seen yet, '
  + 'send one search to find the identifier and wait for its result before using the second search. '
const system = 'Use only the evidence returned by knowledge_search. Follow the supplied searches exactly, one call per step, in order. '
  + 'After completing those searches, answer the original question in Chinese. Return one JSON object with status, answer, and evidence. '
  + 'Use status "supported" with citation_id and a verbatim supporting quote in evidence, or "insufficient" with an empty evidence array. '
  + 'For insufficient evidence, state exactly what the documents do not establish.'
const guidedSynthesis = 'Follow the supplied searches in order, exactly one call per step while the tool is available. '
  + 'When the searches finish or the tool becomes unavailable, answer the original question. '
const autonomousSynthesis = 'Choose the search terms yourself and use up to two searches. '
  + 'When you have enough evidence or the tool becomes unavailable, answer the original question. '
const selectedReferenceInstructions = 'The user selected an explicit reference lookup. '
  + 'Start with one knowledge_follow_reference call using the supplied lookup.directory_query exactly. '
  + 'Then answer the original question from the returned evidence. '
const replaySynthesis = 'Copy the two supplied searches exactly and submit both tool calls in order in the same step. '
  + 'Then answer the original question using the passages from both results. '
const synthesisAnswer = 'Use only evidence returned by knowledge_search. '
  + 'Answer in Chinese. Return one JSON object with status ("supported" when all items have evidence, "partial" when only some do, '
  + 'or "insufficient" when none do) and an items array. '
  + 'Include each supplied item id in order with status, answer and evidence. A supported item needs citation_id and a verbatim supporting quote in evidence. '
  + 'For an insufficient item set answer to null and evidence to [], give a brief reason in Chinese, and do not fill in missing facts from your own knowledge.'

export function budgetFixture(directory, workspace, synthesisArm, holdoutArm,
  { queryHintArm, followupArm, identifierArm, linked = false, reserveIdentifierSearch = false, mixedIdentifierFixture = false,
    dependencyPrototype = false, dependencyPrototypeCase, followReferenceLookup = false, selectedReferenceLookup = false } = {}) {
  assert.ok(!linked || followupArm)
  assert.ok(!(reserveIdentifierSearch || mixedIdentifierFixture) || identifierArm === 'on')
  assert.ok(!dependencyPrototype || mixedIdentifierFixture && !reserveIdentifierSearch)
  assert.ok(!followReferenceLookup || dependencyPrototype)
  assert.ok(!selectedReferenceLookup || followReferenceLookup)
  assert.ok(dependencyPrototypeCase === undefined || dependencyPrototype
    && reservationMixed.cases.some(row => row.id === dependencyPrototypeCase), 'Unknown dependency prototype case')
  const promptArms = [queryHintArm, followupArm, identifierArm].filter(Boolean)
  if (promptArms.length) {
    assert.ok(promptArms.length === 1 && ['on', 'off'].includes(promptArms[0]) && !synthesisArm && !holdoutArm)
    holdoutArm = 'off'
  }
  const replay = synthesisArm === 'replay'
    ? JSON.parse(readFileSync(new URL('../../../evals/results/asterism-knowledge-budget-synthesis-auto-2026-11-15.json', import.meta.url), 'utf8'))
    : undefined
  const replaySearches = replay?.live.turns[0].calls.map(({ query, cross_language }) => ({ query, cross_language }))
  if (replay) {
    assert.ok(replay.live.passed && replay.live.budgetEnabled && replaySearches.length === 2)
    assert.deepEqual(replaySearches.map(search => search.query), replay.replay.queries.map(search => search.query))
  }
  const examples = mixedIdentifierFixture ? reservationMixed.cases : identifierArm ? identifierFixture.cases
    : followupArm ? (linked ? linkedFixture.cases : followup.cases)
    : queryHintArm ? holdout.cases.filter(row => queryHintCases.includes(row.id))
    : holdoutArm ? holdout.cases : synthesisArm ? [synthesis] : ['unsupported-encryption-pages', 'exact-foreign-key-check']
    .map(id => fixture.cases.find(row => row.id === id))
  const sessionId = randomUUID()
  const eligible = selectedReferenceLookup ? examples.filter(row => row.kind === 'dependent') : examples
  const selected = dependencyPrototypeCase === undefined ? eligible : eligible.filter(row => row.id === dependencyPrototypeCase)
  assert.ok(selected.length > 0, 'No eligible evaluation cases')
  const turns = selected.map((example, index) => {
    const { id, question } = example
    const searches = replaySearches ?? (holdoutArm || synthesisArm === 'auto' ? undefined
      : synthesisArm ? synthesis.items.map(item => ({ query: item.searchQuery, cross_language: false }))
      : index === 0 ? archived.cases.find(row => row.id === id).searches
      .map(({ query, translated }) => ({ query, cross_language: translated }))
      : [{ query: example.searchQuery, cross_language: false }])
    const requestId = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
    const items = example.items?.map(item => item.id)
    const lookup = selectedReferenceLookup ? { mode: 'follow_reference', directory_query: example.preflightQueries[0] } : undefined
    return { id, requestId, sessionId: holdoutArm ? randomUUID() : sessionId, searches,
      ...(lookup && { lookup }), prompt: JSON.stringify({ question, searches, items, lookup }) }
  })
  return { directory, workspace, sessionId: holdoutArm ? turns[0].sessionId : sessionId, budgetEnabled: synthesisArm !== 'off',
    combinedSearch: Boolean(replay) || holdoutArm === 'on', synthesisArm, holdoutArm, queryHintArm, followupArm, identifierArm,
    linked, reserveIdentifierSearch, mixedIdentifierFixture, dependencyPrototype, dependencyPrototypeCase, followReferenceLookup,
    selectedReferenceLookup, turns,
    ...(replay && { expectedCandidates: replay.replay.queries.map(search => search.combinedOn) }) }
}

function searchCount(config, plan) {
  if (config.synthesisArm === 'auto' || config.holdoutArm) return 2
  return config.budgetEnabled ? Math.min(plan.searches.length, 2) : plan.searches.length
}

const usedSearch = result => ['ok', 'empty', 'unavailable', 'budget_exceeded'].includes(result.status)
const searchSlotsUsed = results => results.reduce((used, result) => {
  const slots = result.search_slots_used ?? Number(usedSearch(result))
  assert.ok(Number.isInteger(slots) && slots >= 0 && slots <= 2, 'Invalid reported search slot count')
  return used + slots
}, 0)

function modelToolStepLimit(config, plan, results) {
  // One extra step may recover from a prototype rejection that spent no search slot.
  const recoverable = config.dependencyPrototype && results.some(result =>
    ['ambiguous_dependency', 'waiting_for_first_search_result', 'ambiguous_reference_lookup', 'reference_lookup_owns_batch']
      .includes(result.status))
  return searchCount(config, plan) + Number(Boolean(recoverable))
}

/** Inspect real request boundaries without changing the client's search budget. */
export function apply(ctx, config) {
  const autonomous = config.synthesisArm === 'auto' || Boolean(config.holdoutArm)
  const replay = config.synthesisArm === 'replay'
  const batched = autonomous || replay
  const queryHintEnabled = config.queryHintArm === 'on' || Boolean(config.followupArm || config.identifierArm)
  const followupHintEnabled = config.followupArm === 'on'
  const identifierHintEnabled = config.identifierArm === 'on'
  const reservationHintEnabled = Boolean(config.reserveIdentifierSearch)
  const permittedTools = config.selectedReferenceLookup ? ['knowledge_follow_reference']
    : config.followReferenceLookup ? ['knowledge_search', 'knowledge_follow_reference'] : ['knowledge_search']
  const answerInstructions = synthesisAnswer.replace('Use only evidence returned by knowledge_search.',
    'Use only evidence returned by ' + permittedTools.join(' or ') + '.')
  const searchInstructions = config.selectedReferenceLookup ? selectedReferenceInstructions
    : autonomous ? autonomousSynthesis : replay ? replaySynthesis : guidedSynthesis
  const sessions = new Set(config.turns.map(turn => turn.sessionId))
  const rows = config.turns.map(({ id, requestId, sessionId }) => ({ id, requestId, sessionId, steps: [], calls: [], results: [], answer: '' }))
  const report = { sessionId: config.sessionId, budgetEnabled: config.budgetEnabled, combinedSearch: config.combinedSearch,
    ...(config.synthesisArm && { synthesisArm: config.synthesisArm }),
    ...(config.holdoutArm && { holdoutArm: config.holdoutArm }),
    ...(config.queryHintArm && { queryHintArm: config.queryHintArm,
      querySelectionHint: queryHintEnabled ? querySelectionHint : null }),
    ...(config.followupArm && { followupArm: config.followupArm, querySelectionHint,
      followupHint: followupHintEnabled ? followupHint : null }),
    ...(config.identifierArm && { identifierArm: config.identifierArm, querySelectionHint,
      identifierHint: identifierHintEnabled ? identifierHint : null,
      identifierReservationHint: reservationHintEnabled ? identifierReservationHint : null }),
    ...(config.linked && { linked: true }),
    ...(config.mixedIdentifierFixture && { mixedIdentifierFixture: true }),
    ...(config.dependencyPrototype && { dependencyPrototype: true }),
    ...(config.dependencyPrototypeCase && { dependencyPrototypeCase: config.dependencyPrototypeCase }),
    ...(config.followReferenceLookup && { followReferenceLookup: true }),
    ...(config.selectedReferenceLookup && { selectedReferenceLookup: true }),
    callsStarted: 0, blockedAuxiliary: 0, route: null, turns: rows }
  const save = () => atomicJson(join(config.directory, 'observer.json'), report)
  let active
  ctx.on('agent/created', ({ agent }) => {
    if (!sessions.has(agent.session.id)) return
    agent.ctx.tools.restrict({ allow: permittedTools })
    agent.ctx.systemPrompt.section({ name, order: 0, complete: true, interpolate: false,
      text: config.synthesisArm || config.holdoutArm
        ? searchInstructions
          + (queryHintEnabled ? querySelectionHint : '') + (followupHintEnabled ? followupHint : '')
          + (identifierHintEnabled ? identifierHint : '') + (reservationHintEnabled ? identifierReservationHint : '')
          + answerInstructions : system })
    agent.ctx.systemPrompt.suppressRuntimeContext()
  })
  ctx.on('session/event', (session, event) => {
    if (session.id !== active?.sessionId) return
    if (event.type === 'tool/result' && active.calls.some(call => call.id === event.data.message.toolCallId)) {
      const message = event.data.message
      active.results.push({ id: message.toolCallId, content: message.content })
    } else if (event.type === 'assistant/message') {
      const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      if (text.trim()) active.answer = text
    } else if (event.type === 'turn/end') {
      active.endReason = event.data.reason.kind
      save()
    }
  })
  ctx.on('llm/stream', async function* (options, next) {
    if (!sessions.has(options.sessionId) || !isAgentLoopRequest(options) || options.purpose !== undefined) {
      report.blockedAuxiliary++
      save()
      throw new Error('Unexpected model request outside the isolated Knowledge turns')
    }
    try {
      const input = options.messages.filter(message => message.role === 'user')
      const inputSources = [...new Set(input.map(message => message.source?.kind))]
      assert.ok(inputSources.every(kind => ['user', 'runtime-context', 'time-context'].includes(kind)),
        'Unexpected instructions or other user context was blocked before dispatch')
      const humanMessages = input.filter(message => message.source.kind === 'user')
      assert.ok(humanMessages.every(message => config.turns.some(turn => turn.sessionId === options.sessionId && turn.requestId === message.source.rpcId
        && message.content.length === 1 && message.content[0]?.text === turn.prompt)), 'Unexpected user message in history')
      const user = humanMessages.at(-1)
      const plan = config.turns.find(turn => turn.sessionId === options.sessionId && turn.requestId === user?.source.rpcId)
      assert.ok(plan && user.content[0]?.text === plan.prompt, 'Unexpected selected request input')
      active = rows.find(row => row.requestId === plan.requestId)
      const index = active.steps.length
      const results = active.results.map(result => JSON.parse(result.content[0].text))
      const permittedToolSteps = modelToolStepLimit(config, plan, results)
      assert.ok(index <= permittedToolSteps, 'Evaluation model request cap reached')
      const tools = options.tools?.map(tool => tool.name) ?? []
      const runtimeContext = options.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
      const hint = runtimeContext?.content.some(block => block.type === 'text' && block.text.includes(KNOWLEDGE_SEARCH_LIMIT_NOTE)) ?? false
      const previous = options.messages.filter(message => message.role === 'tool'
        && active.calls.some(call => call.id === message.toolCallId))
      const expectedResults = batched ? active.calls.length : index
      const retained = previous.length === expectedResults && active.results.length === expectedResults
        && previous.every((message, i) => message.toolCallId === active.results[i].id
          && JSON.stringify(message.content) === JSON.stringify(active.results[i].content))
      const step = { tools, hint, inputSources, priorResults: previous.length, priorResultsPreserved: retained, finish: null, usage: null }
      if (config.queryHintArm || config.followupArm || config.identifierArm) {
        // Loop-built DSH requests carry their system prompt as the first message.
        const systemMessage = options.messages[0]
        assert.ok(systemMessage?.role === 'system' && systemMessage.source.kind === 'system-prompt',
          'Missing system message at model entry')
        const systemPrompt = systemMessage.content.filter(block => block.type === 'text').map(block => block.text).join('')
        const hintPresent = systemPrompt.includes(querySelectionHint)
        assert.ok(hintPresent === queryHintEnabled, 'Unexpected query selection hint at model entry')
        const followupPresent = systemPrompt.includes(followupHint)
        assert.ok(followupPresent === followupHintEnabled, 'Unexpected follow-up hint at model entry')
        const identifierPresent = systemPrompt.includes(identifierHint)
        assert.ok(identifierPresent === identifierHintEnabled, 'Unexpected identifier hint at model entry')
        const reservationPresent = systemPrompt.includes(identifierReservationHint)
        assert.ok(reservationPresent === reservationHintEnabled, 'Unexpected reservation hint at model entry')
        const testedHint = config.identifierArm ? identifierHint : config.followupArm ? followupHint : querySelectionHint
        const commonPrompt = systemPrompt.replace(testedHint, '').replace(identifierReservationHint, '')
        const expectedQueryHint = config.queryHintArm ? '' : querySelectionHint
        assert.ok(commonPrompt.includes(searchInstructions + expectedQueryHint + answerInstructions),
          'Missing autonomous task instructions at model entry')
        step.queryHintPresent = hintPresent
        step.commonSystemSha256 = createHash('sha256').update(commonPrompt).digest('hex')
        if (config.followupArm) step.followupHintPresent = followupPresent
        if (config.identifierArm) {
          step.identifierHintPresent = identifierPresent
          step.identifierReservationHintPresent = reservationPresent
        }
      }
      active.steps.push(step)
      const used = batched ? searchSlotsUsed(results) : index
      assert.ok(!config.budgetEnabled || used <= 2, 'Recorded Knowledge budget was exceeded')
      const exhausted = config.budgetEnabled && used === 2
      const expectedTools = exhausted ? [] : permittedTools.filter(tool => used === 0 || tool !== 'knowledge_follow_reference')
      assert.deepEqual(tools.toSorted(), expectedTools.toSorted())
      assert.ok(hint === exhausted && retained, 'Current budget hint or retained tool results differed')
      if (config.followReferenceLookup) step.searchSlotsUsed = used
      if (config.dependencyPrototype) {
        const parameter = options.tools?.find(tool => tool.name === 'knowledge_search')?.parameters?.properties?.reserve_followup
        const exposed = parameter?.type === 'boolean'
        assert.equal(exposed, expectedTools.includes('knowledge_search'), 'Unexpected dependency declaration capability at model entry')
        if (exposed) assert.equal(parameter.description, RESERVE_FOLLOWUP_DESCRIPTION,
          'Unexpected dependency declaration description at model entry')
        step.dependencyParameterExposed = exposed
        step.dependencyParameterDescription = exposed ? parameter.description : null
      }
      if (replay && active.results.length) {
        assert.equal(active.results.length, permittedToolSteps, 'Expected both archived searches in one batch')
        for (const [position, result] of active.results.entries()) {
          const { data } = JSON.parse(result.content[0].text)
          const expected = config.expectedCandidates[position]
          assert.equal(data.retrieval.mode, expected.mode)
          assert.deepEqual(data.matches.map(({ filename, section }) => ({ filename, section })),
            expected.results.map(({ filename, section }) => ({ filename, section })), 'Archived candidate order changed')
        }
        step.replayedCandidatesConfirmed = true
      }
      const route = { provider: options.provider, model: options.model }
      assert.deepEqual(route, archived.route, 'Configured model changed from the baseline')
      report.route = route
      report.callsStarted++
      save()
      let toolCalls = 0
      for await (const chunk of next()) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          const args = JSON.parse(chunk.block.arguments)
          // Let the production budget handle a native batch. Keep a separate evaluation safety bound.
          assert.ok(index < permittedToolSteps && !exhausted && ++toolCalls <= (autonomous ? 8 : replay ? permittedToolSteps : 1)
            && expectedTools.includes(chunk.block.name)
            && typeof args.query === 'string' && args.query.trim()
            && (args.cross_language === undefined || typeof args.cross_language === 'boolean')
            && (!config.dependencyPrototype || args.reserve_followup === undefined || typeof args.reserve_followup === 'boolean'),
            'Unexpected tool call was blocked before dispatch')
          if (!autonomous) {
            const expected = plan.searches[active.calls.length]
            assert.ok(args.query === expected.query && (args.cross_language === true) === expected.cross_language,
              'Model did not use the supplied search')
          }
          if (config.selectedReferenceLookup) {
            assert.ok(active.calls.length === 0 && args.query === plan.lookup.directory_query,
              'Model changed the selected directory query or repeated the lookup')
          }
          active.calls.push({ id: chunk.block.id, query: args.query, cross_language: args.cross_language === true,
            ...((config.followupArm || config.identifierArm) && { modelStep: index + 1 }),
            ...(config.dependencyPrototype && { reserve_followup: args.reserve_followup === true }),
            ...(config.followReferenceLookup && { tool: chunk.block.name }) })
        }
        if (chunk.type === 'finish') step.finish = chunk.reason.kind
        if (chunk.type === 'usage') step.usage = chunk.usage
        yield chunk
      }
    } catch (error) {
      report.failure = error.message
      throw error
    } finally { save() }
  })
}

const supports = (hit, item) => item.support !== null
  && hit.filename === item.support.filename && hit.text.includes(item.support.passage)

function verifyMissingItem(item) {
  assert.equal(item.status, 'insufficient')
  assert.equal(item.answer, null)
  assert.deepEqual(item.evidence, [])
  assert.ok(typeof item.reason === 'string' && item.reason.trim(), 'Missing evidence gap explanation')
}

async function verifySupportedItem(item, spec, hits, readCitation) {
  assert.equal(item.status, 'supported')
  assert.match(item.answer, new RegExp(spec.answerPattern, 'i'))
  assert.ok(item.evidence?.length > 0, 'Missing citation')
  const citations = item.evidence.map(cite => {
    const hit = hits.find(match => match.citation_id === cite.citation_id)
    assert.ok(hit && supports(hit, spec)
      && typeof cite.quote === 'string' && cite.quote.trim() && hit.text.includes(cite.quote),
      'Citation did not match the supporting passage for ' + item.id)
    return { hit, quote: cite.quote }
  })
  assert.ok(citations.some(({ quote }) => quote.includes(spec.support.passage)),
    'Missing the quote that directly supports ' + item.id)
  for (const { hit, quote } of citations) await readCitation(hit, quote)
}

export async function verifySynthesis(answer, results, arm, readCitation) {
  const matches = results.map(result => result.data?.matches ?? [])
  const hits = matches.flat()
  const summaries = synthesis.items.map(item => ({
    id: item.id,
    evidenceAvailable: hits.some(hit => supports(hit, item)),
  }))
  const supported = summaries.filter(item => item.evidenceAvailable).map(item => item.id)
  const insufficient = summaries.filter(item => !item.evidenceAvailable).map(item => item.id)
  const expected = arm === 'auto' ? { insufficient,
    status: insufficient.length === 0 ? 'supported' : supported.length > 0 ? 'partial' : 'insufficient' }
    : arm === 'replay' ? { ...synthesis.expected.off, searches: 2 } : synthesis.expected[arm]
  if (arm === 'auto') assert.ok(results.filter(usedSearch).length <= 2)
  else {
    assert.equal(results.length, expected.searches)
    assert.deepEqual(supported, expected.supported)
  }
  assert.equal(answer.status, expected.status)
  assert.deepEqual(answer.items.map(item => item.id), summaries.map(item => item.id))
  for (const [index, item] of answer.items.entries()) {
    const spec = synthesis.items[index]
    if (expected.insufficient.includes(item.id)) {
      verifyMissingItem(item)
    } else {
      await verifySupportedItem(item, spec, hits, readCitation)
    }
    summaries[index].modelStatus = item.status
  }
  return { status: answer.status, items: summaries,
    queryCoverage: matches.map(passages => synthesis.items.filter(item => passages.some(hit => supports(hit, item))).map(item => item.id)) }
}

/** Evidence misses and malformed answers are observations, so later questions can still run. */
export async function verifyHoldout(id, rawAnswer, results, readCitation) {
  const spec = holdout.cases.find(row => row.id === id) ?? followup.cases.find(row => row.id === id)
    ?? linkedFixture.cases.find(row => row.id === id)
    ?? identifierFixture.cases.find(row => row.id === id)
    ?? reservationMixed.cases.find(row => row.id === id)
  assert.ok(spec)
  assert.ok(searchSlotsUsed(results) <= 2)
  const matches = results.map(({ data }) => data?.matches ?? [...(data?.directory_matches ?? []), ...(data?.reference_matches ?? [])])
  const hits = matches.flat()
  let answer
  let formatError
  try {
    answer = JSON.parse(rawAnswer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    assert.deepEqual(answer.items.map(item => item.id), spec.items.map(item => item.id))
    const supported = answer.items.filter(item => item.status === 'supported').length
    assert.equal(answer.status, supported === spec.items.length ? 'supported' : supported ? 'partial' : 'insufficient')
  } catch (error) { formatError = error.message }
  const items = []
  for (const expected of spec.items) {
    const item = Array.isArray(answer?.items) ? answer.items.find(row => row?.id === expected.id) : undefined
    const row = { id: expected.id, answerInCorpus: expected.support !== null,
      evidenceAvailable: hits.some(hit => supports(hit, expected)), modelStatus: item?.status ?? null,
      grounded: false, declined: false }
    try {
      if (item?.status === 'insufficient') {
        verifyMissingItem(item)
        row.declined = true
      } else {
        assert.equal(item?.status, 'supported', 'Missing valid item status')
        assert.ok(expected.support, 'Claim has no support in the corpus')
        await verifySupportedItem(item, expected, hits, readCitation)
        row.grounded = true
      }
    } catch (error) { row.error = error.message }
    items.push(row)
  }
  return { id, status: answer?.status ?? null, ...(formatError && { formatError }), items,
    queryCoverage: matches.map(passages => spec.items.filter(item => passages.some(hit => supports(hit, item))).map(item => item.id)) }
}

/** Select the library and send both messages through the same browser-facing Host routes as the panel. */
export async function verifyBudgetThroughHost(loginUrl, config) {
  const origin = new URL(loginUrl).origin
  const observer = join(config.directory, 'observer.json')
  const receipts = []
  let failure
  let synthesisAssessment
  const citationChecks = []
  const holdoutAssessments = []
  try {
    const login = await fetch(loginUrl, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
    assert.equal(login.status, 303)
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie, 'Missing local Host login cookie')
    const api = async (path, method = 'GET', body, contentType = 'application/json') => {
      const response = await fetch(new URL('/api/' + path, origin), { method, headers: {
        Cookie: cookie, Origin: origin, ...(body !== undefined && { 'Content-Type': contentType }),
      }, body: body === undefined || contentType !== 'application/json' ? body : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(25000) })
      assert.ok(response.ok, `${method} ${path} returned ${response.status}`)
      return response.json()
    }
    const call = async (method, request) => {
      const reply = await api(method, 'POST', { type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } })
      assert.ok(reply.result?.ok, `${method} failed: ${reply.result?.error?.code}`)
      return reply.result.value
    }
    const readCitation = async (hit, quote) => {
      const source = await api('memoryhub/knowledge?' + new URLSearchParams({
        action: 'source', id: hit.document_id, version: hit.version, chunk: hit.chunk,
      }))
      assert.equal(source.text, hit.text)
      assert.equal(source.is_current, true)
      citationChecks.push({ id: hit.citation_id, quote, current: true })
    }
    const documents = config.mixedIdentifierFixture ? reservationMixed.documents : config.identifierArm ? identifierFixture.documents
      : config.linked ? linkedFixture.documents : fixture.documents
    for (const [filename, content] of Object.entries(documents)) {
      await api('memoryhub/knowledge-upload?' + new URLSearchParams({ filename }), 'POST', content, 'application/octet-stream')
    }
    const sessions = new Set()
    for (const plan of config.turns) {
      const scoped = { sessionId: plan.sessionId }
      if (!sessions.has(plan.sessionId)) {
        const created = await call('session/create', { ...scoped, cwd: config.workspace })
        assert.equal(created.sessionId, plan.sessionId)
        const binding = await api('memoryhub/session-binding?' + new URLSearchParams({ session_id: plan.sessionId }),
          'PUT', { new_library_name: 'Isolated Knowledge budget verification' })
        assert.equal(binding.session_id, plan.sessionId)
        sessions.add(plan.sessionId)
      }
      const params = new URLSearchParams({ session_id: plan.sessionId, request_id: plan.requestId })
      const receipt = await api('memoryhub/prompt-library?' + params, 'PUT', { library_id: 'knowledge' })
      assert.equal(receipt.session_id, plan.sessionId)
      assert.equal(receipt.request_id, plan.requestId)
      assert.equal(receipt.library?.id, 'knowledge')
      receipts.push(receipt)
      const before = await call('session/state', scoped)
      await call('session/prompt', { ...scoped, requestId: plan.requestId, mode: 'queue',
        content: [{ type: 'text', text: plan.prompt }] })
      let waited
      for (let attempt = 0; attempt < 4; attempt++) {
        waited = await call('session/wait', { ...scoped, afterSeq: before.cursor, maxMessages: 16, timeoutMs: 15000 })
        if (waited.reason !== 'timeout') break
      }
      assert.equal(waited?.reason, 'idle', 'Knowledge turn did not become idle')
      const row = JSON.parse(readFileSync(observer, 'utf8')).turns.find(turn => turn.id === plan.id)
      assert.equal(row.endReason, 'completed')
      const results = row.results.map(result => JSON.parse(result.content[0].text))
      const autonomous = config.synthesisArm === 'auto' || Boolean(config.holdoutArm)
      const replay = config.synthesisArm === 'replay'
      const batched = autonomous || replay
      const count = batched ? row.steps.length - 1 : searchCount(config, plan)
      assert.ok(count <= modelToolStepLimit(config, plan, results) && row.calls.length === (batched ? results.length : count))
      assert.deepEqual(row.steps.map(step => step.finish), [...Array(count).fill('tool-calls'), 'stop'])
      if (replay) assert.ok(count === 1 && results.length === 2 && row.steps.at(-1).replayedCandidatesConfirmed)
      if (config.holdoutArm) {
        holdoutAssessments.push(await verifyHoldout(plan.id, row.answer, results, readCitation))
        continue
      }
      const answer = JSON.parse(row.answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
      if (config.synthesisArm) {
        if (!autonomous) assert.deepEqual(results.map(result => result.status), Array(searchCount(config, plan)).fill('ok'))
        synthesisAssessment = await verifySynthesis(answer, results, config.synthesisArm, readCitation)
        continue
      }
      assert.deepEqual(results.map(result => result.status), plan.searches.length === 2 ? ['empty', 'ok'] : ['ok'])
      if (plan.searches.length === 2) {
        assert.equal(answer.status, 'insufficient')
        assert.deepEqual(answer.evidence, [])
        assert.match(answer.answer, /加密/)
      } else {
        assert.equal(answer.status, 'supported')
        assert.match(answer.answer, /(?:一|1)\s*行/)
        assert.ok(answer.evidence.length > 0)
        for (const cite of answer.evidence) {
          const hit = results[0].data.matches.find(match => match.citation_id === cite.citation_id)
          assert.ok(hit?.filename === 'pragma.md' && cite.quote.includes('one row') && hit.text.includes(cite.quote))
          await readCitation(hit, cite.quote)
        }
      }
    }
  } catch (error) { failure = error.message }
  const observed = existsSync(observer) ? JSON.parse(readFileSync(observer, 'utf8')) : { callsStarted: 0 }
  const report = { ...observed, receipts, citationChecks, ...(synthesisAssessment && { synthesisAssessment }),
    ...(config.holdoutArm && { holdoutAssessments }),
    passed: !failure && !observed.failure,
    failure: observed.failure ?? failure ?? null }
  atomicJson(join(config.directory, 'report.json'), report)
  return report
}
