import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { apply, markerOnly, purpose, recover, retryInput } from './knowledge-final-reply-retry.mjs'
import { retryEvidence } from '../plugins/memory-tools/src/knowledge-finalization-core.mjs'

const markers = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="glob">*</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
const doc = '257f39ed-9212-4c26-a365-71918354308e'
const hit = { document_id: doc, version: 1, chunk: 2, citation_id: `${doc}/v1/c2`, filename: 'guide.md',
  is_current: true, start_line: 12, end_line: 14, text: 'Verified body.', source_product: 'go', source_release: '1.25' }
const scope = { source_product: 'go', source_release: '1.25', status: 'present' }

function fixture(matches = [hit]) {
  const data = JSON.stringify({ status: matches.length ? 'ok' : 'empty', data: { matches, source_scope: scope } })
  return { knowledge: true, end: 'completed', answer: markers,
    steps: [{ tools: ['knowledge_search'], calls: [{ id: 'c1', name: 'knowledge_search', args: scope }] },
      { tools: [], calls: [], finish: 'stop', receivedResults: ['c1'] }], results: [{ id: 'c1', text: data }] }
}

test('detect only complete marker replies without surrounding prose', () => {
  assert.ok(markerOnly(markers))
  assert.ok(markerOnly(`${markers}\n${markers}`))
  for (const answer of ['', 'Actual answer.', `Code example:\n${markers}`, `\`\`\`\n${markers}\n\`\`\``, markers.slice(0, -2)]) {
    assert.equal(markerOnly(answer), false)
  }
})

test('take only evidence received in the final Knowledge step', () => {
  const row = fixture()
  row.results.push({ id: 'c2', text: '{"external":"OTHER_PROMPT"}' })
  const input = retryInput(row, 'What happened?')
  assert.deepEqual(input, { question: 'What happened?', passages: [{ file: 'guide.md', from: 12, to: 14,
    citation_id: hit.citation_id, text: 'Verified body.', chunk: 2, source_release: '1.25' }] })
  assert.equal(retryInput({ ...row, knowledge: false }, 'q'), null)
  assert.equal(retryInput({ ...row, end: 'error' }, 'q'), null)
  assert.equal(retryInput({ ...row, answer: 'A normal answer' }, 'q'), null)
  row.steps.at(-1).tools = ['knowledge_search']
  assert.equal(retryInput(row, 'q'), null)
})

test('deferred parallel searches do not consume evidence slots in a supplemental reply', () => {
  const row = fixture()
  const append = (id, text) => {
    row.steps[0].calls.push({ id, name: 'knowledge_search', args: scope })
    row.steps.at(-1).receivedResults.push(id)
    row.results.push({ id, text })
  }
  append('held', '{"status":"waiting_for_first_search_result"}')
  append('second', row.results[0].text)
  assert.deepEqual(retryEvidence(row, 'q').sources, [hit])
  append('third', row.results[0].text)
  assert.equal(retryEvidence(row, 'q'), null)
})

test('skip absent, stale, mismatched, or oversized evidence', () => {
  assert.equal(retryInput(fixture([]), 'q'), null)
  for (const changed of [{ is_current: false }, { source_release: '1.24' }, { text: '长'.repeat(9000) }, { citation_id: 'invalid' }]) {
    assert.equal(retryInput(fixture([{ ...hit, ...changed }]), 'q'), null)
  }
  assert.equal(retryInput(fixture([hit, { ...hit, text: 'conflicting archive' }]), 'q'), null)
  const row = fixture()
  row.steps[0].calls[0].name = 'web_search'
  assert.equal(retryInput(row, 'q'), null)
})

test('reference mode keeps unresolved directory evidence but rejects stale evidence and mixed tool types', () => {
  const row = fixture()
  row.steps[0].calls[0] = { id: 'c1', name: 'knowledge_follow_reference', args: {} }
  const write = status => { row.results[0].text = JSON.stringify({ status, data: { directory_matches: [hit] } }) }
  const read = () => retryEvidence(row, '按 Go 1.25 文档查', () => ({ product: 'go', release: '1.25' }), 'knowledge_follow_reference')
  write('reference_unresolved')
  assert.equal(read().input.reference_status, 'reference_unresolved')
  assert.deepEqual(read().sources, [hit])
  assert.equal(retryInput(row, 'q'), null)
  write('reference_source_changed')
  assert.equal(read(), null)
  write('reference_unresolved')
  assert.equal(retryEvidence(row, 'q', () => ({ product: 'go', release: '1.24' }), 'knowledge_follow_reference'), null)
})

test('the DSH adapter receives one separately marked request without tools and with the original body', async t => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime).await()
  t.after(async () => { await ctx.fiber.dispose() })
  const calls = []
  class Fixture extends LlmAdapter {
    async resolveModel(provider, model) {
      const high = { id: 'high', name: 'High' }
      const efforts = model === 'current-model' ? [{ id: 'off', name: 'Off' }, high] : [high]
      return { provider, id: model, name: model, reasoning: { efforts, defaultEffort: 'high' } }
    }
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', index: 0, text: `The body is verified. ${hit.citation_id}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['fixture'], new Fixture())
  const selection = { provider: 'fixture', model: 'current-model' }
  const input = retryInput(fixture(), 'Confirm the body')
  const result = await recover(ctx.llm, selection, input, new AbortController().signal)
  assert.equal(result.status, 'answered')
  assert.deepEqual(result.citations, [hit.citation_id])
  assert.equal(calls.length, 1)
  assert.deepEqual([calls[0].provider, calls[0].model, calls[0].purpose], ['fixture', 'current-model', purpose])
  assert.equal(calls[0].tools?.length ?? 0, 0)
  assert.equal(calls[0].maxTokens, 1200)
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal(result.reasoningEffort, 'off')
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), input)

  const requiredThinking = await recover(ctx.llm, { ...selection, model: 'reasoning-required' }, input, new AbortController().signal)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].model, 'reasoning-required')
  assert.equal(calls[1].reasoningEffort, 'high')
  assert.equal(requiredThinking.reasoningEffort, 'high')
})

test('reject marker-only and unverified answers while recognizing a separate insufficient-evidence result', async () => {
  const input = retryInput(fixture(), 'q')
  const selection = { provider: 'fixture', model: 'current-model' }
  const substitute = (value, finish = 'stop') => ({ async prepareCall(config) {
    return { config, async *stream() {
      yield { type: 'text-delta', index: 0, text: value }
      yield { type: 'finish', reason: { kind: finish } }
    } }
  } })
  const signal = new AbortController()
  assert.equal((await recover(substitute(markers), selection, input, signal.signal)).status, 'no_safe_reply')
  assert.equal((await recover(substitute(`Citation ${doc}/v1/c3`), selection, input, signal.signal)).status, 'unknown_citation')
  assert.equal((await recover(substitute('Unverified answer.'), selection, input, signal.signal)).status, 'missing_citation')
  assert.equal((await recover(substitute(`Malformed citation ${hit.citation_id}suffix`), selection, input, signal.signal)).status, 'missing_citation')
  const insufficient = await recover(substitute('INSUFFICIENT_EVIDENCE'), selection, input, signal.signal)
  assert.equal(insufficient.status, 'insufficient_evidence')
  assert.equal(insufficient.answer, undefined)
  const truncated = await recover(substitute(`Unfinished reply ${hit.citation_id}`, 'max-tokens'), selection, input, signal.signal)
  assert.equal(truncated.status, 'max-tokens')
  assert.equal(truncated.answer, undefined)
  signal.abort(new Error('Cancelled fixture'))
  await assert.rejects(recover({ prepareCall: () => assert.fail('cancelled request dispatched') }, selection, input, signal.signal), /Cancelled/)
})

test('the isolated run tries each abnormal result once and stops provider calls after an account error', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'asterism-final-reply-'))
  const reportFile = join(directory, 'report.json'), execute = join(directory, 'execute')
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash' }
  const input = retryInput(fixture(), 'Question')
  const plan = [{ id: 'first', input }, { id: 'second', input }, { id: 'blocked', input }, { id: 'normal', input: null }]
  let cleanup, calls = 0
  const ctx = { agentDefaultModel: { currentSelection: () => selection }, effect: effect => { cleanup = effect() },
    deepseekAccount: { getState: async () => ({ status: 'credential-stored' }) },
    llm: { async prepareCall(config) {
      const first = ++calls === 1
      return { config, async *stream() {
        if (first) yield { type: 'text-delta', index: 0, text: `A grounded response. ${hit.citation_id}` }
        yield { type: 'finish', reason: first ? { kind: 'stop' }
          : { kind: 'error', failure: { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: 'Private error details.' } } }
      } }
    } } }
  t.after(() => {
    cleanup?.()
    for (const path of [reportFile, execute]) rmSync(path, { force: true })
    rmdirSync(directory)
  })
  apply(ctx, { directory, plan })
  writeFileSync(execute, '', { flag: 'wx' })
  let report
  for (const deadline = Date.now() + 3000; Date.now() < deadline; await delay(20)) {
    if (!existsSync(reportFile)) continue
    report = JSON.parse(readFileSync(reportFile, 'utf8'))
    if (report.state === 'provider_blocked') break
  }
  assert.equal(report.state, 'provider_blocked')
  assert.equal(report.requests, 2)
  assert.equal(calls, 2)
  assert.deepEqual(report.rows.map(row => row.retry?.status ?? 'untouched'), ['answered', 'error', 'skipped_after_provider_error', 'untouched'])
  assert.equal(report.rows[1].retry.failureCode, 'ACCOUNT_SIGN_IN_REQUIRED')
  assert.ok(!JSON.stringify(report).includes('Private error details.'))
})
