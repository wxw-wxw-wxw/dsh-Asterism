import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { knowledgeSourceScopes } from '../plugins/memory-tools/src/knowledge-source-scope.ts'
import { cueAfterEmptySearches, emptyReplyCue, verifyNaturalEmptyReplyStep, verifyProductionEmptyReplyContext,
  verifyTransferEmptyReplyResult } from './knowledge-empty-answer-cue.mjs'
import { projectSingleTermEvidence, singleTermEvidenceCue } from './knowledge-single-term-evidence.mjs'
import { nativeSourceArgs, nativeSourceWindows, withNativeSourceCheck } from './knowledge-native-source-check.mjs'
import { combinedValidationCases, compatibilityCase, completedHoldoutPairs, definitionHintIds, definitionQueryHint, documentationQueryHint, exactDefinitionTransferCases, finalReplyHint, formalHoldoutCases, keywordRankingCases, nativeTargetAllowed, overallKnowledgeCases, queryHintCases, releaseLabelsForFixture, releaseValidationCases,
  withDefinitionQueryHint, withDocumentationQueryHint, withFinalReplyHint } from './knowledge-plugin-ab.mjs'
import { deduplicateSentenceSearches, isPurePageNavigation, matchesExcerpt, omitCoveredSentenceExcerpts, projectSentenceResult,
  verifySentenceResults } from './knowledge-sentence-excerpts.mjs'

test('native calibration resolves legitimate relative paths and denies paths outside the frozen workspace', () => {
  const root = resolve('frozen')
  assert.equal(nativeTargetAllowed(root, 'grep', { pattern: 'foo' }), true)
  assert.equal(nativeTargetAllowed(root, 'read', { file_path: join(root, 'source.md') }), true)
  assert.equal(nativeTargetAllowed(root, 'grep', { path: 'missing-folder', pattern: 'foo' }), true)
  assert.equal(nativeTargetAllowed(root, 'read', { file_path: '../secret.md' }), false)
  assert.equal(nativeTargetAllowed(root, 'glob', { pattern: '../*.md' }), false)
  assert.equal(nativeTargetAllowed(root, 'glob', { pattern: '/tmp/*.md' }), false)
  assert.equal(nativeTargetAllowed(root, 'grep', { pattern: 'foo', include: '../*.md' }), false)
})

test('hybrid source checks accept one frozen file and preserve the requested edition', () => {
  const files = ['postgresql-16-merge.md', 'postgresql-17-merge.md']
  const question = '按 PostgreSQL 17 官方文档说明 MERGE。'
  const settings = { mode: 'keyword' }
  assert.deepEqual(nativeSourceArgs({ ...settings, query: '@source postgresql-17-merge.md | ## Synopsis' }, question, files),
    { file: files[1], literal: '## Synopsis' })
  assert.equal(nativeSourceArgs({ ...settings, query: '@source postgresql-16-merge.md | ## Synopsis' }, question, files), null)
  assert.equal(nativeSourceArgs({ ...settings, query: '@source ../secret.md | content' }, question, files), null)
  assert.equal(nativeSourceArgs({ mode: 'vector', query: '@source postgresql-17-merge.md | ## Synopsis' }, question, files), null)
})

test('hybrid instructions preserve native request identity and the tool-free finishing step', () => {
  const options = markAgentLoopRequest({ tools: [{ name: 'knowledge_search', description: 'Search the current library.' }], messages: [] })
  const hybrid = withNativeSourceCheck(options, ['notes.md'])
  assert.ok(isAgentLoopRequest(hybrid))
  assert.equal(hybrid.messages, options.messages)
  assert.ok(hybrid.tools[0].description.includes('@source filename'))
  const final = markAgentLoopRequest({ messages: [] })
  assert.equal(withNativeSourceCheck(final, ['notes.md']), final)
})

test('native source windows read only the selected file and treat the expression as literal', async () => {
  const workspace = resolve('frozen')
  const path = join(workspace, 'a.md')
  const grep = { execute: async args => {
    assert.deepEqual(args, { path, pattern: '(?i)Conn\\.Close' })
    return { matches: [{ path: 'elsewhere.md', lineNumber: 2, line: 'Conn.Close' }, { path, lineNumber: 3, line: 'Conn.Close' }] }
  } }
  const read = { execute: async args => {
    assert.equal(args.file_path, path)
    return { path, lines: [{ number: 3, text: 'Conn.Close' }, { number: 4, text: 'Returns the connection.' }] }
  } }
  const ctx = { tools: { get: name => name === 'grep' ? grep : read } }
  const signal = new AbortController().signal
  assert.deepEqual(await nativeSourceWindows(ctx, workspace, { file: 'a.md', literal: 'Conn.Close' }, { signal }),
    [{ filename: 'a.md', start_line: 3, end_line: 4, text: 'Conn.Close\nReturns the connection.' }])
})

test('resuming the current holdout preserves only complete pairs without quota errors', () => {
  const cases = [{ id: 'paired' }, { id: 'quota' }, { id: 'single' }]
  const previous = { comparison: { B: 'current-knowledge-defaults', manifestSha256: 'frozen' },
    model: ['deepseek-account', 'deepseek-flash'], manifest: { cases },
    results: [{ id: 'paired', arm: 'B' }, { id: 'paired', arm: 'A' }, { id: 'quota', arm: 'A' },
      { id: 'quota', arm: 'B', failure: { code: 'ACCOUNT_QUOTA', status: 402 } }, { id: 'single', arm: 'A' }] }
  assert.deepEqual(completedHoldoutPairs(previous, 'frozen', cases), previous.results.slice(0, 2))
  assert.throws(() => completedHoldoutPairs(previous, 'edited', cases))
})

test('query hint replaces only the existing Knowledge description sentence and preserves step-scoped dispatch', () => {
  const tool = { name: 'knowledge_search', parameters: { query: { type: 'string' } },
    description: 'Two searches. First search with one distinctive term or a few space-separated terms in the question language. Cite a source.' }
  const original = markAgentLoopRequest({ system: 'study system', messages: [], tools: [tool] })
  const effective = withDocumentationQueryHint(original)
  assert.ok(isAgentLoopRequest(effective))
  assert.equal(effective.system, original.system)
  assert.equal(effective.messages, original.messages)
  assert.equal(effective.tools[0].parameters, tool.parameters)
  assert.equal(effective.tools[0].description, `Two searches. ${documentationQueryHint} Cite a source.`)
  assert.match(tool.description, /the question language/)
  const withoutTool = { messages: [] }
  assert.equal(withDocumentationQueryHint(withoutTool), withoutTool)
  assert.throws(() => withDocumentationQueryHint({ tools: [{ ...tool, description: 'Changed upstream.' }] }))
  assert.equal(new Set(queryHintCases).size, 8)
})

test('definition trial changes only one tool description and leaves both citation and edition instructions', () => {
  const old = 'For a named API, method, or type such as sync.Pool or PureJSON, search its exact name alone first without explanatory words.'
  const tool = { name: 'knowledge_search', parameters: { query: { type: 'string' } },
    description: `Two searches. ${old} Cite sources within the selected edition.` }
  const original = markAgentLoopRequest({ system: 'study system', messages: [], tools: [tool] })
  const effective = withDefinitionQueryHint(original)
  assert.ok(isAgentLoopRequest(effective))
  assert.equal(effective.messages, original.messages)
  assert.equal(effective.system, original.system)
  assert.equal(effective.tools[0].parameters, tool.parameters)
  assert.equal(effective.tools[0].description, `Two searches. ${definitionQueryHint} Cite sources within the selected edition.`)
  assert.ok(original.tools[0].description.includes(old))
  const withoutTool = { tools: [] }
  assert.equal(withDefinitionQueryHint(withoutTool), withoutTool)
  assert.throws(() => withDefinitionQueryHint({ tools: [{ ...tool, description: 'Changed upstream.' }] }))
  assert.equal(new Set(definitionHintIds).size, 6)
})

test('release replay tags named public fixtures and compares a missing edition separately', () => {
  assert.deepEqual(releaseLabelsForFixture('postgresql-17-merge.md'), { source_product: 'postgresql', source_release: '17' })
  assert.deepEqual(releaseLabelsForFixture('go-1.25-http-request.md'), { source_product: 'go', source_release: '1.25' })
  assert.throws(() => releaseLabelsForFixture('notes-17.md'))
  const cases = releaseValidationCases({ cases: [{ id: 'p02-read-committed', question: '后一次能看到新数据吗？' },
    { id: 'p03-merge-version', question: '维护 PostgreSQL 16 和 17 两套数据库时，能否都用 MERGE RETURNING？请分别判断。' }] })
  assert.deepEqual(cases.map(item => item.id), ['p02-read-committed', 'p03-merge-version', 'missing-postgresql-18'])
  assert.deepEqual(cases.map(item => knowledgeSourceScopes(item.question).map(scope => scope.release)), [['17'], ['16', '17'], ['18']])
  assert.deepEqual(cases.at(-1).claims, [])
  assert.deepEqual(knowledgeSourceScopes(compatibilityCase.question), [])
})

test('the final reply cue applies only after tool results with no usable tools', () => {
  const messages = [{ role: 'user' }, { role: 'tool' }]
  const withTool = markAgentLoopRequest({ system: 'Existing context', messages, tools: [{ name: 'knowledge_search' }] })
  assert.equal(withFinalReplyHint(withTool), withTool)
  const initial = markAgentLoopRequest({ messages: [{ role: 'user' }], tools: [] })
  assert.equal(withFinalReplyHint(initial), initial)
  const final = markAgentLoopRequest({ system: 'Existing context', messages, tools: [] })
  const effective = withFinalReplyHint(final)
  assert.ok(isAgentLoopRequest(effective))
  assert.equal(effective.messages, messages)
  assert.equal(effective.tools, final.tools)
  assert.equal(effective.system, `Existing context\n\n${finalReplyHint}`)
})

test('the formal holdout selects all 12 locked cases and rejects a changed split', () => {
  const ids = ['f-p11', 'f-p12', 'f-p13', 'f-g11', 'f-g12', 'f-g13', 'f-i11', 'f-i12', 'f-i13', 'f-x07', 'f-x08', 'f-x09']
  const cases = ids.map((id, index) => ({ id, split: 'holdout', claims: new Array(index > 8 ? 0 : index < 7 ? 2 : 1) }))
  const handle = { suite: 'asterism-rag-formal-v1', counts: { development: 36, holdout: 12 },
    cases: [{ id: 'f-p01', split: 'development' }, ...cases] }
  assert.deepEqual(formalHoldoutCases(handle), cases)
  assert.throws(() => formalHoldoutCases({ ...handle, cases: cases.slice(1) }))
  assert.throws(() => formalHoldoutCases({ ...handle, cases: cases.toReversed() }))
})

test('the expanded comparison locks its technical control and synthetic transfer cohorts', () => {
  const holdout = ['f-p11', 'f-p12', 'f-p13', 'f-g11', 'f-g12', 'f-g13', 'f-i11', 'f-i12', 'f-i13', 'f-x07', 'f-x08', 'f-x09']
    .map((id, index) => ({ id, split: 'holdout', claims: new Array(index > 8 ? 0 : index < 7 ? 2 : 1) }))
  const development = ['f-p02', 'f-p07', 'f-p10', 'f-g03', 'f-g06', 'f-g10',
    'f-i02', 'f-i06', 'f-i10', 'f-x01', 'f-x02', 'f-x06']
    .map((id, index) => ({ id, split: 'development', claims: new Array(index % 3 === 2 ? 0 : 1) }))
  const technical = { suite: 'asterism-rag-formal-v1', counts: { development: 36, holdout: 12 }, cases: [...development, ...holdout] }
  assert.deepEqual(overallKnowledgeCases(technical), [...holdout, ...development])
  assert.throws(() => overallKnowledgeCases({ ...technical, cases: technical.cases.slice(1) }))
  const cases = Array.from({ length: 12 }, (_, index) => ({ id: String(index), split: 'synthetic', claims: index < 8 ? [{}] : [] }))
  const notes = { suite: 'asterism-knowledge-personal-notes-v1', counts: { synthetic: 12 }, cases }
  assert.deepEqual(overallKnowledgeCases(notes), cases)
  assert.throws(() => overallKnowledgeCases({ ...notes, suite: 'asterism-knowledge-repo-notes-transfer-v1' }))
  assert.throws(() => overallKnowledgeCases({ ...notes, cases: [...cases.slice(0, -1), cases[0]] }))
})

test('the Go definition transfer cohort is disjoint from the six prior topics and protects its no-answer case', () => {
  const ids = ['f-g02', 'f-g06', 'f-g07', 'f-g09', 'f-g10']
  const cases = ids.map((id, index) => ({ id, split: 'development', claims: new Array([1, 1, 1, 2, 0][index]) }))
  const manifest = { suite: 'asterism-rag-formal-v1', counts: { development: 36, holdout: 12 },
    cases: [...cases, ...definitionHintIds.map(id => ({ id, split: 'holdout' }))] }
  assert.deepEqual(exactDefinitionTransferCases(manifest), cases)
  assert.throws(() => exactDefinitionTransferCases({ ...manifest,
    cases: [...cases.slice(0, 4), { ...cases[4], claims: [{}] }] }))
})

test('combined validation uses a fixed independent development sample with two unanswerable cases', () => {
  const ids = ['f-p03', 'f-p08', 'f-g03', 'f-g10', 'f-i05', 'f-i10', 'f-x02', 'f-x03']
  const cases = ids.map((id, index) => ({ id, split: 'development', claims: new Array([1, 2, 1, 0, 1, 0, 2, 2][index]) }))
  const manifest = { suite: 'asterism-rag-formal-v1', counts: { development: 36, holdout: 12 }, cases }
  assert.deepEqual(combinedValidationCases(manifest), cases)
  assert.throws(() => combinedValidationCases({ ...manifest, cases: [...cases.slice(0, -1), { ...cases.at(-1), split: 'holdout' }] }))
  assert.deepEqual(keywordRankingCases(manifest).map(item => item.id), ['f-p03', 'f-x02', 'f-i10', 'f-x03'])
})

test('the excerpt comparison keeps the original top three and admits only bound current excerpts', () => {
  const loc = { citation_id: 'retained/v1/c1', source_product: 'go', source_release: '1.25', is_current: true }
  const baseline = [1, 2, 3].map(index => ({ ...loc, citation_id: `retained/v1/c${index}` }))
  const source = { ...loc, citation_id: 'retained/v1/c4', text: 'First line.\nVerified sentence.\nLast line.', start_line: 6, end_line: 8 }
  const hit = { ...source, text: 'Verified sentence.', start_line: 7, end_line: 7 }
  matchesExcerpt(hit, source)
  assert.throws(() => matchesExcerpt({ ...hit, start_line: 8, end_line: 8 }, source))
  assert.throws(() => matchesExcerpt({ ...hit, is_current: false }, source))
  const args = { query: 'context 取消 错误' }, scope = { source_product: 'go', source_release: '1.25' }
  const original = JSON.stringify({ status: 'ok', data: { matches: baseline, source_scope: { ...scope, status: 'present' } } })
  const search = { args, scope, baseline, additional: [hit] }
  assert.equal(projectSentenceResult(original, search, false).text, original)
  const projected = projectSentenceResult(original, search, true)
  assert.deepEqual(JSON.parse(projected.text).data.matches, [...baseline, { ...hit, excerpt: true }])
  const options = body => ({ messages: [{ role: 'tool', toolCallId: 'slot', content: [{ type: 'text', text: body }] }] })
  const expected = new Map([['slot', projected]])
  assert.deepEqual(verifySentenceResults(options(projected.text), expected), [{ id: 'slot', bytes: projected.bytes, extra: 1 }])
  assert.throws(() => verifySentenceResults(options(original), expected))
  assert.throws(() => projectSentenceResult(original, { ...search, baseline: baseline.toReversed() }, true))
  assert.throws(() => projectSentenceResult(original, { ...search, additional: [{ ...hit, text: '文'.repeat(129) }] }, true))
  assert.throws(() => projectSentenceResult(original, { ...search, additional: [{ ...hit, source_release: '1.24' }] }, true))
  const almostFull = { ...JSON.parse(original), padding: '' }
  almostFull.padding = 'a'.repeat(16384 - Buffer.byteLength(JSON.stringify(almostFull)))
  const boundary = JSON.stringify(almostFull)
  assert.equal(projectSentenceResult(boundary, search, false).bytes, 16384)
  assert.throws(() => projectSentenceResult(boundary, search, true))
})

test('only identical extra excerpts within the same source scope and turn are removed', () => {
  const hit = { citation_id: 'doc/v1/c2', start_line: 4, end_line: 4, text: 'Verified sentence.', is_current: true }
  const otherSpan = { ...hit, start_line: 5, end_line: 5 }
  const otherCitation = { ...hit, citation_id: 'other-doc/v1/c2' }
  const otherText = { ...hit, text: 'Another verified sentence.' }
  const scope = { source_product: 'go', source_release: '1.25' }
  const first = { args: { query: 'first' }, scope, baseline: [hit], additional: [hit] }
  const second = { args: { query: 'second' }, scope: { ...scope }, baseline: [hit],
    additional: [{ ...hit }, otherCitation] }
  const differentSpan = { ...second, additional: [otherSpan] }
  const differentText = { ...second, additional: [otherText] }
  const unrestricted = { ...second, scope: {}, additional: [hit] }
  assert.deepEqual(deduplicateSentenceSearches([first, second, differentSpan, differentText, unrestricted]), [first,
    { ...second, additional: [otherCitation] }, differentSpan, differentText, unrestricted])
  assert.deepEqual(second.additional, [hit, otherCitation])
  assert.deepEqual(deduplicateSentenceSearches([second]), [second])
  assert.deepEqual(deduplicateSentenceSearches([second, first])[1].additional, [])
})

test('whole-passage coverage requires exact current evidence in the same scope and a visible batch', () => {
  const scope = { source_product: 'go', source_release: '1.25' }
  const full = { ...scope, citation_id: 'doc/v2/c4', version: 2, is_current: true,
    start_line: 6, end_line: 8, text: 'Identical words.\nOther words.\nEnd.' }
  const excerpt = { ...full, start_line: 6, end_line: 6, text: 'Identical words.' }
  const extra = { scope, baseline: [], additional: [excerpt] }
  const cover = { scope: { ...scope }, baseline: [full], additional: [] }
  assert.deepEqual(omitCoveredSentenceExcerpts([extra, cover], [2])[0].additional, [])
  assert.deepEqual(omitCoveredSentenceExcerpts([extra, cover], [1, 1])[0].additional, [excerpt])
  assert.deepEqual(omitCoveredSentenceExcerpts([cover, extra], [1, 1])[1].additional, [])
  assert.deepEqual(omitCoveredSentenceExcerpts([extra], [1])[0].additional, [excerpt])
  assert.deepEqual(extra.additional, [excerpt])
  for (const source of [{ ...cover, scope: {} }, { ...cover, baseline: [{ ...full, version: 1 }] },
    { ...cover, baseline: [{ ...full, is_current: false }] }, { ...cover, baseline: [{ ...full, citation_id: 'other/v2/c4' }] },
    { ...cover, baseline: [{ ...full, text: 'Other words.\nIdentical words.\nEnd.' }] }]) {
    assert.deepEqual(omitCoveredSentenceExcerpts([extra, source], [2])[0].additional, [excerpt])
  }
  assert.throws(() => omitCoveredSentenceExcerpts([extra, cover], [1]))
})

test('only a complete opening import header and navigation bar classify as pure page navigation', () => {
  const source = { filename: 'worker.md', start_line: 1, text: [
    '# worker', '', 'Source: https://example.test/docs/worker.html', '', '| Worker Setup ', '   | Prev | Up | Chapter 2 | Home | Next ', '',
  ].join('\r\n') }
  assert.equal(isPurePageNavigation(source), true)
  assert.equal(isPurePageNavigation({ ...source, start_line: 9 }), false)
  assert.equal(isPurePageNavigation({ ...source, filename: 'another.md' }), false)
  for (const text of [source.text + '\nWorkers are limited to four per queue.',
    source.text + '\n```sql\nSELECT 1;\n```', source.text.replace('Source:', 'See:'),
    source.text.replace('| Prev | Up | Chapter 2 | Home | Next', '| Workers | Min | Max | Default | Unit'),
    source.text.replace('Chapter 2', ''),
    '# worker\n\nSource: https://example.test/docs/worker.html',
    '\n| Prev | Up | Chapter 2 | Home | Next |\n']) {
    assert.equal(isPurePageNavigation({ ...source, text }), false)
  }
})

test('the empty reply cue requires two complete normal empty receipts', () => {
  const pack = item => ({ text: JSON.stringify(item), bytes: Buffer.byteLength(JSON.stringify(item)), extra: 0 })
  const empty = { status: 'empty', truncated: false, data: { matches: [], retrieval: { mode: 'empty' } } }
  const receipt = pack(empty)
  const result = cueAfterEmptySearches([receipt], receipt)
  assert.deepEqual(JSON.parse(result.text), { ...empty, data: { ...empty.data, final_reply_hint: emptyReplyCue } })
  assert.equal(result.bytes, Buffer.byteLength(result.text))
  assert.equal(cueAfterEmptySearches([], receipt), receipt)
  assert.equal(cueAfterEmptySearches([receipt, receipt], receipt), receipt)
  for (const bad of [{ ...empty, status: 'unavailable' }, { ...empty, status: 'source_version_missing' },
    { ...empty, truncated: true }, { ...empty, data: { ...empty.data, matches: [{}] } },
    { ...empty, data: { ...empty.data, source_scope: { status: 'missing' } } }]) {
    const other = pack(bad)
    assert.equal(cueAfterEmptySearches([other], receipt), receipt)
    assert.equal(cueAfterEmptySearches([receipt], other), other)
  }
  const large = pack({ ...empty, notice: 'x'.repeat(16190) })
  assert.equal(cueAfterEmptySearches([receipt], large), large)
})

test('the production double-empty comparison verifies one cue in the current runtime context', () => {
  const runtime = text => ({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text }] })
  const earlier = runtime('Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:54382".')
  const otherHost = runtime('Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:54383".')
  const current = runtime('Budget reached.')
  const withCue = runtime(`Budget reached.\n${emptyReplyCue}`)
  const system = 'Pinned system prompt.'
  const baseline = verifyProductionEmptyReplyContext({ system, messages: [earlier, current] }, 0)
  const experimental = verifyProductionEmptyReplyContext({ system, messages: [otherHost, withCue] }, 1)
  assert.deepEqual(experimental, { ...baseline, cues: 1, bytes: baseline.bytes + Buffer.byteLength('\n' + emptyReplyCue) })
  assert.throws(() => verifyProductionEmptyReplyContext({ system, messages: [withCue, current] }, 1))
  assert.throws(() => verifyProductionEmptyReplyContext({ system, messages: [earlier, withCue] }, 0))
  assert.throws(() => verifyProductionEmptyReplyContext({ system, messages: [withCue, withCue] }, 1))
})

test('the transfer comparison requires the expected hit or normal miss without changing the receipt', () => {
  const scope = { source_product: 'go', source_release: '1.25' }
  const base = { args: { query: 'context cause', ...scope }, scope }
  const expectedPassage = { file: 'go-1.25-context.md', contains: 'CancelFunc does not set the cause.' }
  const hit = { filename: expectedPassage.file, text: 'The returned CancelFunc does not set the cause.' }
  const source_scope = { ...scope, status: 'present' }
  const hitResult = JSON.stringify({ status: 'ok', truncated: false, data: { source_scope, matches: [hit] } })
  const missResult = JSON.stringify({ status: 'empty', truncated: false, data: { source_scope, matches: [], retrieval: { mode: 'empty' } } })
  assert.equal(verifyTransferEmptyReplyResult(hitResult, { ...base, expectedPassage }).text, hitResult)
  assert.equal(verifyTransferEmptyReplyResult(missResult, { ...base, expectedPassage: null }).text, missResult)
  assert.throws(() => verifyTransferEmptyReplyResult(hitResult, { ...base, expectedPassage: null }))
  assert.throws(() => verifyTransferEmptyReplyResult(missResult, { ...base, expectedPassage }))
  assert.throws(() => verifyTransferEmptyReplyResult(hitResult,
    { ...base, expectedPassage: { ...expectedPassage, contains: 'unrelated text' } }))
  assert.throws(() => verifyTransferEmptyReplyResult(hitResult, { ...base, scope: { ...scope, source_release: '1.24' }, expectedPassage }))
})

test('natural search checks both the observed receipts and remaining tool availability before expecting the cue', () => {
  const receipt = (status, data, truncated = false) => ({
    role: 'tool', content: [{ type: 'text', text: JSON.stringify({ status, data, truncated }) }],
  })
  const empty = receipt('empty', { matches: [], retrieval: { mode: 'empty' } })
  const hit = receipt('ok', { matches: [{}] })
  const runtime = suffix => ({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Budget state' + suffix }] })
  const check = (receipts, suffix = '', tools = [], enabled = true) =>
    verifyNaturalEmptyReplyStep({ tools, messages: [...receipts, runtime(suffix)] }, enabled)
  assert.equal(check([empty, empty], '\n' + emptyReplyCue).cue, true)
  assert.equal(check([empty, empty], '', [], false).eligible, true)
  assert.equal(check([empty, empty], '', [{}]).eligible, false)
  assert.deepEqual(check([empty, hit]).statuses, ['empty', 'ok'])
  assert.equal(check([empty]).eligible, false)
  assert.equal(check([empty, { ...empty, isError: true }]).eligible, false)
  assert.throws(() => check([empty, empty]))
  assert.throws(() => check([empty, hit], '\n' + emptyReplyCue))
})

test('single-term guidance appends one note and preserves the receipt and source IDs', () => {
  const expectedPassage = { file: 'guide.md', contains: 'returns the passage' }
  const search = { args: { query: 'entry passage' }, scope: {}, expectedPassage, expectedTerm: 'passage' }
  const hit = { filename: 'guide.md', text: 'It returns the passage.', citation_id: 'source/v1/c2' }
  const retrieval = { mode: 'single_term', term: 'passage', note: 'Original guidance.' }
  const payload = { status: 'ok', truncated: false, data: { matches: [hit], retrieval } }
  const original = JSON.stringify(payload)
  assert.equal(projectSingleTermEvidence(original, search, false).text, original)
  const projected = projectSingleTermEvidence(original, search, true)
  assert.deepEqual(JSON.parse(projected.text), { ...payload, data: { matches: [hit],
    retrieval: { ...retrieval, note: retrieval.note + ' ' + singleTermEvidenceCue } } })
  assert.equal(projected.bytes, Buffer.byteLength(projected.text))
  assert.throws(() => projectSingleTermEvidence(original, { ...search, expectedTerm: 'different' }, true))
  const empty = JSON.stringify({ status: 'empty', truncated: false, data: { matches: [], retrieval: { mode: 'empty' } } })
  assert.equal(projectSingleTermEvidence(empty, { ...search, expectedPassage: null, expectedTerm: undefined }, true).text, empty)
})
