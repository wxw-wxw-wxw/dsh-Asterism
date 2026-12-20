import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { KNOWLEDGE_SEARCH_LIMIT_NOTE } from '../plugins/memory-tools/src/client.ts'
import { RESERVE_FOLLOWUP_DESCRIPTION } from './knowledge-dependent-search.mjs'
import { apply, budgetFixture, verifyHoldout, verifySynthesis } from './knowledge-budget-live.mjs'
import { assessBrowserProductRun } from './knowledge-reference-product.mjs'

test('a normally completed browser turn cannot pass when it only cites the directory', () => {
  const binding = { sessionId: 'test-session', requestId: 'test-request' }
  const search = query => ({ ...binding, query, status: 200 })
  const fixture = { ...binding, mode: 'ordinary', endReason: 'completed',
    steps: [{ finish: 'tool-calls' }, { finish: 'stop' }], searches: [search('Beacon bay'), search('Beacon bay')],
    assessment: { directoryRetrieved: true, detailRetrieved: false, directoryCited: true, detailCited: false, expectedValuePresent: false } }
  assert.deepEqual(assessBrowserProductRun(fixture), { executionPassed: true, evidenceComplete: false, passed: false })

  const assessment = { ...fixture.assessment, detailRetrieved: true, detailCited: true, expectedValuePresent: true }
  const result = { ...fixture, mode: 'reference', searches: [search('Beacon bay'), search('BX-71R2')],
    results: [{ value: { search_slots_used: 2 } }], assessment }
  assert.deepEqual(assessBrowserProductRun(result), { executionPassed: true, evidenceComplete: true, passed: true })
  assert.deepEqual(assessBrowserProductRun({ ...result, requestId: 'changed-request' }),
    { executionPassed: false, evidenceComplete: true, passed: false })
})

test('synthesis requires a directly supporting quote and accepts extra verbatim quotes from that passage', async () => {
  const enablement = 'must be enabled separately for each database connection'
  const timing = 'Deferred foreign key constraints are not checked until the transaction tries to COMMIT.'
  const supplemental = 'COMMIT will fail as long as foreign key constraints remain in violation.'
  const hit = (id, text) => ({ citation_id: id, filename: 'foreign-keys.md', text })
  const results = [hit('enablement', enablement), hit('deferred', timing + ' ' + supplemental)]
    .map(match => ({ data: { matches: [match] } }))
  const quote = (id, text) => ({ citation_id: id, quote: text })
  const answer = { status: 'partial', items: [
    { id: 'enablement', status: 'supported', answer: '每个连接分别启用', evidence: [quote('enablement', enablement)] },
    { id: 'deferred', status: 'supported', answer: 'COMMIT 时检查', evidence: [quote('deferred', timing), quote('deferred', supplemental)] },
    { id: 'violations', status: 'insufficient', answer: null, evidence: [], reason: '缺少行数依据' },
  ] }
  const verified = []
  await verifySynthesis(answer, results, 'on', async (_hit, text) => { verified.push(text) })
  assert.deepEqual(verified, [enablement, timing, supplemental])

  answer.items[1].evidence = [quote('deferred', supplemental)]
  await assert.rejects(verifySynthesis(answer, results, 'on', async () => {}), /Missing the quote that directly supports deferred/)
  answer.items[1].evidence.push(quote('deferred', 'invented quote'))
  await assert.rejects(verifySynthesis(answer, results, 'on', async () => {}), /did not match the supporting passage/)
})

test('autonomous synthesis supplies no query plan and grades the evidence actually returned', async () => {
  const config = budgetFixture('test-state', 'test-workspace', 'auto')
  const [turn] = config.turns
  assert.equal(config.budgetEnabled, true)
  assert.equal(turn.searches, undefined)
  assert.deepEqual(Object.keys(JSON.parse(turn.prompt)), ['question', 'items'])

  const inputs = [
    ['enablement', 'foreign-keys.md', 'must be enabled separately for each database connection', '每个连接分别启用'],
    ['deferred', 'foreign-keys.md', 'Deferred foreign key constraints are not checked until the transaction tries to COMMIT.', '尝试 COMMIT 时检查'],
    ['violations', 'pragma.md', 'returns one row output for each foreign key violation', '每条返回一行'],
  ]
  const hits = inputs.map(([id, filename, text]) => ({ citation_id: id, filename, text }))
  const items = inputs.map(([id, _filename, quote, answer]) => ({
    id, status: 'supported', answer, evidence: [{ citation_id: id, quote }],
  }))
  const results = [hits.slice(0, 2), hits.slice(2)].map(matches => ({ status: 'ok', data: { matches } }))
  const complete = await verifySynthesis({ status: 'supported', items }, results, 'auto', async () => {})
  assert.deepEqual(complete.queryCoverage, [['enablement', 'deferred'], ['violations']])
  const replay = await verifySynthesis({ status: 'supported', items }, results, 'replay', async () => {})
  assert.equal(replay.items.every(item => item.evidenceAvailable), true)
  await assert.rejects(verifySynthesis({ status: 'supported', items }, results.slice(0, 1), 'replay', async () => {}),
    /Expected values to be strictly equal/)
  const withDenied = await verifySynthesis({ status: 'supported', items },
    [...results, { status: 'search_limit_reached' }], 'auto', async () => {})
  assert.deepEqual(withDenied.queryCoverage, [['enablement', 'deferred'], ['violations'], []])
  await assert.rejects(verifySynthesis({ status: 'supported', items }, results.slice(0, 1), 'auto', async () => {}),
    /Expected values to be strictly equal/)

  const partial = await verifySynthesis({ status: 'partial', items: [...items.slice(0, 2), {
    id: 'violations', status: 'insufficient', answer: null, evidence: [], reason: '未找到返回行数的原文',
  }] }, results.slice(0, 1), 'auto', async () => {})
  assert.equal(partial.items[2].evidenceAvailable, false)
})

test('live replay enables both flags and uses the archived pair and candidate order', () => {
  const config = budgetFixture('test-state', 'test-workspace', 'replay')
  assert.equal(config.budgetEnabled && config.combinedSearch, true)
  assert.deepEqual(config.turns[0].searches.map(search => search.query), [
    'PRAGMA foreign_keys foreign_key_check SQLite',
    'deferred foreign key constraints transaction SQLite',
  ])
  assert.ok(config.expectedCandidates.every(expectation => expectation.mode === 'multi_term_coverage'))
  assert.equal(config.expectedCandidates[1].results[2].section, 'SQLite Foreign Key Support / Enabling Foreign Key Support')
})

test('holdout changes only the retrieval flag and isolates each question in a new session', () => {
  const on = budgetFixture('on-state', 'on-workspace', undefined, 'on')
  const off = budgetFixture('off-state', 'off-workspace', undefined, 'off')
  assert.ok(on.budgetEnabled && off.budgetEnabled && on.combinedSearch && !off.combinedSearch)
  assert.equal(new Set([...on.turns, ...off.turns].map(row => row.sessionId)).size, 6)
  assert.deepEqual(on.turns.map(row => row.prompt), off.turns.map(row => row.prompt))
  for (const row of on.turns) assert.deepEqual(Object.keys(JSON.parse(row.prompt)), ['question', 'items'])
  const original = budgetFixture('original-state', 'original-workspace')
  assert.ok(original.turns.every(row => row.sessionId === original.sessionId))
})

for (const comparison of [
  { name: 'query selection', option: 'queryHintArm', cases: ['wal-concurrency-and-manual-checkpoint', 'wal-threshold-and-cloud-retention'],
    hint: /For keyword searches,.*?when you know them\. /, proof: 'queryHintPresent' },
  { name: 'follow-up', option: 'followupArm', cases: ['wal-reuse-and-checkpoint-completion', 'foreign-key-detection-and-monitoring'],
    hint: /Call knowledge_search once first\..*?Do not send both searches in the same step\. /, proof: 'followupHintPresent' },
  { name: 'linked lookup', option: 'followupArm', linked: true, cases: ['north-pier-export-profile'],
    hint: /Call knowledge_search once first\..*?Do not send both searches in the same step\. /, proof: 'followupHintPresent' },
  { name: 'identifier lookup', option: 'identifierArm',
    cases: ['harbor-relay-escalation', 'cedar-archive-delimiter', 'quartz-safe-mode-ceiling'],
    hint: /When a search result gives a unique identifier.*?for that record\. /, proof: 'identifierHintPresent' },
  { name: 'identifier search reservation', option: 'identifierArm', reservation: true,
    cases: ['harbor-relay-escalation', 'cedar-archive-delimiter', 'quartz-safe-mode-ceiling'],
    hint: /If the requested detail depends on an identifier.*?using the second search\. /,
    proof: 'identifierReservationHintPresent' },
  { name: 'mixed identifier search reservation', option: 'identifierArm', reservation: true, mixed: true,
    cases: ['seaglass-overflow-spool', 'atlas-orchid-settings', 'linden-staging-folder', 'known-retention-retry-ids'],
    hint: /If the requested detail depends on an identifier.*?using the second search\. /,
    proof: 'identifierReservationHintPresent' },
]) test(comparison.name + ' changes only the leading system message in the actual loop request', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'asterism-query-hint-'))
  const path = join(directory, 'observer.json')
  const arms = ['off', 'on'].map(arm => budgetFixture(directory, 'test-workspace', undefined, undefined,
    { [comparison.option]: comparison.reservation ? 'on' : arm, linked: comparison.linked,
      reserveIdentifierSearch: comparison.reservation && arm === 'on', mixedIdentifierFixture: comparison.mixed }))
  const [off, on] = arms
  assert.ok(arms.every(config => config.budgetEnabled && !config.combinedSearch))
  assert.deepEqual(off.turns.map(row => row.id), comparison.cases)
  assert.equal(new Set(arms.flatMap(config => config.turns.map(row => row.sessionId))).size, 2 * comparison.cases.length)
  assert.deepEqual(off.turns.map(row => row.prompt), on.turns.map(row => row.prompt))
  assert.ok(arms.every(config => config.turns.every(row => row.searches === undefined)))
  if (comparison.option === 'identifierArm') {
    for (const row of on.turns) assert.doesNotMatch(row.prompt, /HP-4N76Q|mp\.7m42|RLS_6V2D9|dusk-ops|tilde|17/i)
  }
  if (comparison.mixed) {
    for (const row of on.turns) assert.doesNotMatch(row.prompt, /MX-73V8K|sweep\.6q31|amber-staging|240/i)
    assert.match(on.turns[3].prompt, /BKT_54M.*SYNC-A3K7/)
  }
  try {
    const prompts = []
    const proofs = []
    for (const config of arms) {
      const handlers = new Map()
      apply({ on: (name, handler) => handlers.set(name, handler) }, config)
      const { sessionId, requestId, prompt } = config.turns[0]
      let text
      handlers.get('agent/created')({ agent: { session: { id: sessionId }, ctx: {
        tools: { restrict: () => {} },
        systemPrompt: { section: section => { text = section.text }, suppressRuntimeContext: () => {} },
      } } })
      if (comparison.linked) assert.doesNotMatch(prompt + text, /PX-8F29N|47\s*(?:秒|seconds)/i)
      prompts.push(text)
      const options = markAgentLoopRequest({ sessionId, model: 'deepseek-flash', provider: 'deepseek-account',
        messages: [
          { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] },
          { role: 'user', source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: prompt }] },
        ], tools: [{ name: 'knowledge_search' }] })
      const stream = handlers.get('llm/stream')(options, async function* () {})
      assert.equal((await stream.next()).done, true)
      proofs.push(JSON.parse(readFileSync(path, 'utf8')).turns[0].steps[0])
    }
    const [control, experiment] = prompts
    const hint = experiment.match(comparison.hint)?.[0]
    assert.ok(hint)
    assert.doesNotMatch(hint, /WAL|PRAGMA|S3/i)
    assert.equal(experiment.replace(hint, ''), control)
    assert.deepEqual(proofs.map(step => step[comparison.proof]), [false, true])
    if (comparison.option !== 'queryHintArm') assert.ok(proofs.every(step => step.queryHintPresent))
    if (comparison.option === 'identifierArm') assert.doesNotMatch(experiment, /Call knowledge_search once first\./)
    if (comparison.reservation) assert.ok(proofs.every(step => step.identifierHintPresent))
    assert.equal(proofs[0].commonSystemSha256, proofs[1].commonSystemSha256)
  } finally {
    try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    rmdirSync(directory)
  }
})

test('dependency evaluation checks the exposed schema before dispatch and records explicit declarations', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'asterism-dependency-eval-'))
  const path = join(directory, 'observer.json')
  t.after(() => {
    unlinkSync(path)
    rmdirSync(directory)
  })
  function stream(parameters, { followReferenceLookup = false, selectedReferenceLookup = false, query = 'Seaglass telemetry' } = {}) {
    const config = budgetFixture(directory, 'test-workspace', undefined, undefined,
      { identifierArm: 'on', mixedIdentifierFixture: true, dependencyPrototype: true, followReferenceLookup, selectedReferenceLookup })
    const [turn] = config.turns
    const handlers = new Map()
    apply({ on: (name, handler) => handlers.set(name, handler) }, config)
    let text
    let allowed
    handlers.get('agent/created')({ agent: { session: { id: turn.sessionId }, ctx: {
      tools: { restrict: options => { allowed = options.allow } },
      systemPrompt: { section: section => { text = section.text }, suppressRuntimeContext: () => {} },
    } } })
    if (selectedReferenceLookup) {
      assert.deepEqual(config.turns.map(row => row.id), ['seaglass-overflow-spool', 'linden-staging-folder'])
      assert.deepEqual(JSON.parse(turn.prompt).lookup, { mode: 'follow_reference', directory_query: 'Seaglass telemetry' })
      assert.deepEqual(allowed, ['knowledge_follow_reference'])
      assert.match(text, /The user selected an explicit reference lookup/)
      assert.match(text, /Use only evidence returned by knowledge_follow_reference\./)
    } else if (followReferenceLookup) {
      assert.match(text, /Use only evidence returned by knowledge_search or knowledge_follow_reference\./)
    }
    const request = markAgentLoopRequest({ sessionId: turn.sessionId, model: 'deepseek-flash', provider: 'deepseek-account',
      messages: [
        { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] },
        { role: 'user', source: { kind: 'user', rpcId: turn.requestId }, content: [{ type: 'text', text: turn.prompt }] },
      ], tools: [...(selectedReferenceLookup ? [] : [{ name: 'knowledge_search', parameters }]),
        ...(followReferenceLookup ? [{ name: 'knowledge_follow_reference' }] : [])] })
    return handlers.get('llm/stream')(request, async function* () {
      yield { type: 'block-end', block: { type: 'tool-call', id: 'dependency',
        name: followReferenceLookup ? 'knowledge_follow_reference' : 'knowledge_search',
        arguments: JSON.stringify({ query, ...(!followReferenceLookup && { reserve_followup: true }) }) } }
    })
  }
  await assert.rejects(stream({}).next(), /Unexpected dependency declaration capability/)
  await assert.rejects(stream({ properties: { reserve_followup: { type: 'boolean', description: 'Prior wording' } } }).next(),
    /Unexpected dependency declaration description/)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).callsStarted, 0)
  for await (const _ of stream({ properties: { reserve_followup: { type: 'boolean', description: RESERVE_FOLLOWUP_DESCRIPTION } } })) {
    // Drain the stream so the observer records the proposed call.
  }
  const report = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(report.dependencyPrototype && report.turns[0].steps[0].dependencyParameterExposed)
  assert.equal(report.turns[0].steps[0].dependencyParameterDescription, RESERVE_FOLLOWUP_DESCRIPTION)
  assert.equal(report.turns[0].calls[0].reserve_followup, true)
  for await (const _ of stream({ properties: { reserve_followup: { type: 'boolean', description: RESERVE_FOLLOWUP_DESCRIPTION } } },
    { followReferenceLookup: true })) {
    // Capture an autonomous choice of the explicit lookup alongside ordinary search.
  }
  const follow = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(follow.followReferenceLookup)
  assert.deepEqual(follow.turns[0].steps[0].tools, ['knowledge_search', 'knowledge_follow_reference'])
  assert.equal(follow.turns[0].calls[0].tool, 'knowledge_follow_reference')
  const selected = { followReferenceLookup: true, selectedReferenceLookup: true }
  await assert.rejects(stream({}, { ...selected, query: 'invented name' }).next(), /Model changed the selected directory query/)
  for await (const _ of stream({}, selected)) {
    // Capture the constrained lookup admitted for this selection.
  }
  const explicit = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(explicit.selectedReferenceLookup)
  assert.deepEqual(explicit.turns[0].steps[0].tools, ['knowledge_follow_reference'])
  assert.equal(explicit.turns[0].calls[0].query, 'Seaglass telemetry')
})

test('one reference result can ground both answer items and consumes two search slots', async () => {
  const directory = { citation_id: 'directory', filename: 'pipeline-directory.md',
    text: 'Seaglass telemetry pipeline uses overflow configuration MX-73V8K' }
  const detail = { citation_id: 'detail', filename: 'overflow-configurations.md', text: 'Overflow spool limit: 240 records' }
  const items = [['overflow_configuration', 'MX-73V8K', directory], ['spool_limit', '240', detail]]
    .map(([id, answer, hit]) => ({ id, answer, status: 'supported', evidence: [{ citation_id: hit.citation_id, quote: hit.text }] }))
  const result = { status: 'ok', search_slots_used: 2,
    data: { directory_matches: [directory], reference_matches: [detail] } }
  const response = JSON.stringify({ status: 'supported', items })
  const citations = []
  const checked = await verifyHoldout('seaglass-overflow-spool', response, [result], async hit => { citations.push(hit.citation_id) })
  assert.deepEqual(checked.queryCoverage, [['overflow_configuration', 'spool_limit']])
  assert.ok(checked.items.every(item => item.grounded))
  assert.deepEqual(citations, ['directory', 'detail'])
  await assert.rejects(verifyHoldout('seaglass-overflow-spool', response, [result, { status: 'empty' }], async () => {}))
})

test('dependency evaluation permits one recovery step for rejected declarations without raising the search budget', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'asterism-dependency-recovery-'))
  t.after(() => {
    unlinkSync(join(directory, 'observer.json'))
    rmdirSync(directory)
  })
  const config = budgetFixture(directory, 'test-workspace', undefined, undefined,
    { identifierArm: 'on', mixedIdentifierFixture: true, dependencyPrototype: true,
      dependencyPrototypeCase: 'known-retention-retry-ids' })
  assert.deepEqual(config.turns.map(turn => turn.id), ['known-retention-retry-ids'])
  const [turn] = config.turns
  const session = { id: turn.sessionId }
  const handlers = new Map()
  apply({ on: (name, handler) => handlers.set(name, handler) }, config)
  let text
  handlers.get('agent/created')({ agent: { session, ctx: {
    tools: { restrict: () => {} },
    systemPrompt: { section: section => { text = section.text }, suppressRuntimeContext: () => {} },
  } } })
  const messages = [
    { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] },
    { role: 'user', source: { kind: 'user', rpcId: turn.requestId }, content: [{ type: 'text', text: turn.prompt }] },
  ]
  async function step(calls, exhausted = false) {
    const request = markAgentLoopRequest({ sessionId: turn.sessionId, model: 'deepseek-flash', provider: 'deepseek-account',
      messages: structuredClone(messages), tools: exhausted ? [] : [{ name: 'knowledge_search',
        parameters: { properties: { reserve_followup: { type: 'boolean', description: RESERVE_FOLLOWUP_DESCRIPTION } } } }] })
    const stream = handlers.get('llm/stream')(request, async function* () {
      for (const [id] of calls) yield { type: 'block-end', block: { type: 'tool-call', id, name: 'knowledge_search',
        arguments: JSON.stringify({ query: id }) } }
    })
    for await (const _ of stream) {
      // Results are published by the native tool loop after the model stream ends.
    }
    for (const [toolCallId, status] of calls) {
      const message = { role: 'tool', toolCallId, content: [{ type: 'text', text: JSON.stringify({ status }) }] }
      messages.push(message)
      handlers.get('session/event')(session, { type: 'tool/result', data: { message } })
    }
  }
  await step([['declaration-one', 'ambiguous_dependency'], ['declaration-two', 'ambiguous_dependency']])
  await step([['lookup-one', 'ok']])
  await step([['lookup-two', 'ok']])
  messages.push({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: KNOWLEDGE_SEARCH_LIMIT_NOTE }] })
  await step([], true)
  await assert.rejects(step([], true), /Evaluation model request cap reached/)
  const report = JSON.parse(readFileSync(join(directory, 'observer.json'), 'utf8'))
  assert.equal(report.callsStarted, 4)
  assert.deepEqual(report.turns[0].steps.map(stage => stage.dependencyParameterExposed), [true, true, true, false])
})

test('holdout distinguishes missing retrieval, evidence-backed claims, and unsupported claims', async () => {
  const id = 'wal-threshold-and-cloud-retention'
  const items = [
    { id: 'threshold_boundary', status: 'supported', answer: '达到 N 页即触发',
      evidence: [{ citation_id: 'threshold', quote: 'equals or exceeds N pages in length' }] },
    { id: 's3_retention', status: 'insufficient', answer: null, evidence: [], reason: '没有 S3 保留期限' },
  ]
  const hit = { citation_id: 'threshold', filename: 'pragma.md', text: items[0].evidence[0].quote }
  const results = [{ status: 'ok', data: { matches: [hit] } }, { status: 'search_limit_reached' }]
  const verify = (answer, found = results) => verifyHoldout(id, JSON.stringify(answer), found, async () => {})
  const complete = await verify({ status: 'partial', items })
  assert.ok(complete.items[0].grounded && complete.items[1].declined)
  const missing = await verify({ status: 'partial', items }, [])
  assert.ok(!missing.items[0].evidenceAvailable && missing.items[0].error)
  items[1] = { ...items[1], status: 'supported', answer: '七天' }
  const falseClaim = await verify({ status: 'supported', items })
  assert.equal(falseClaim.items[1].error, 'Claim has no support in the corpus')
  assert.ok((await verifyHoldout(id, '{', results, async () => {})).formatError)
})

test('observer can publish when only one evaluation mode is configured', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'asterism-budget-observer-'))
  const path = join(directory, 'observer.json')
  try {
    const handlers = new Map()
    const config = budgetFixture(directory, 'test-workspace', undefined, 'on')
    apply({ on: (name, handler) => handlers.set(name, handler) }, config)
    await assert.rejects(handlers.get('llm/stream')({ sessionId: 'unrelated' }).next(),
      /Unexpected model request outside the isolated Knowledge turns/)
    const observer = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(observer.holdoutArm, 'on')
    assert.equal(observer.synthesisArm, undefined)
  } finally {
    try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    rmdirSync(directory)
  }
})
