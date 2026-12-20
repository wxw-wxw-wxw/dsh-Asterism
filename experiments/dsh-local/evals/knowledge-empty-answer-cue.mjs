import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { MAX_OUTPUT_BYTES } from '../plugins/memory-tools/src/client.ts'
import { emptyReplyCue, isNormalEmptyKnowledgeResult } from '../plugins/memory-tools/src/knowledge-empty-reply.mjs'

export { emptyReplyCue }
export const independentEmptyReplySuite = 'asterism-knowledge-empty-independent-v1'
export const transferEmptyReplySuite = 'asterism-knowledge-empty-transfer-v1'

export function independentEmptyReplyPlan(plan) {
  const transfer = plan.suite === transferEmptyReplySuite
  assert.ok(transfer || plan.suite === independentEmptyReplySuite)
  assert.deepEqual(plan.cases.map(item => item.id), transfer
    ? ['transfer-postgres-cutover-delay', 'transfer-gin-ingress-limit', 'transfer-gin-body-reuse', 'transfer-go-deadline-cause']
    : ['empty-go-flush-workers', 'empty-gin-session-policy', 'empty-postgres-failover-quorum'])
  if (transfer) assert.deepEqual(plan.cases.map(({ passages }) => passages.map(Boolean)),
    [[false, false], [false, false], [true, false], [true, true]])
  return { ...plan, split: 'holdout', cases: plan.cases.map(({ id, question, queries, scope, passages, claims }) => {
    assert.ok(typeof question === 'string' && question.trim() && question.length <= 400)
    assert.ok(queries.length === 2 && new Set(queries).size === 2 && queries.every(q => typeof q === 'string' && q.trim() && q.length <= 200))
    assert.ok(Object.keys(scope).length === 0 || Object.keys(scope).length === 2
      && typeof scope.source_product === 'string' && typeof scope.source_release === 'string')
    if (transfer) {
      assert.ok(Array.isArray(claims) && claims.length > 0 && claims.every(claim => typeof claim === 'string' && claim.trim()))
      assert.ok(passages.every(passage => passage === null || /^[a-z0-9.-]+\.md$/.test(passage.file)
        && typeof passage.contains === 'string' && passage.contains.trim()))
    }
    const searches = queries.map((query, index) => ({ args: { query, ...scope }, scope, baseline: [], additional: [],
      ...(transfer && { expectedPassage: passages[index] }) }))
    return { id, question, queries, searches, searchBatches: [2], split: 'holdout', claims: transfer ? claims : [],
      ...(transfer && { passages }) }
  }) }
}

/** Require the frozen evidence gate while returning the native receipt unchanged. */
export function verifyTransferEmptyReplyResult(text, search) {
  const result = JSON.parse(text)
  const { expectedPassage, scope } = search
  assert.equal(result.truncated, false)
  assert.deepEqual(result.data.source_scope, Object.keys(scope).length ? { ...scope, status: 'present' } : undefined)
  if (expectedPassage) {
    assert.equal(result.status, 'ok')
    assert.ok(result.data.matches.some(hit => hit.filename === expectedPassage.file && hit.text.includes(expectedPassage.contains)),
      `Missing frozen evidence for ${search.args.query}`)
  } else assert.ok(isNormalEmptyKnowledgeResult(result), `Expected a normal empty result for ${search.args.query}`)
  const bytes = Buffer.byteLength(text)
  assert.ok(bytes <= MAX_OUTPUT_BYTES)
  return { text, bytes, extra: 0 }
}

/** Put the instruction on the second settled tool receipt after confirming both are empty. */
export function cueAfterEmptySearches(receipts, latest) {
  if (receipts.length !== 1) return latest
  const [first, second] = [...receipts, latest].map(receipt => JSON.parse(receipt.text))
  if (![first, second].every(isNormalEmptyKnowledgeResult)) return latest
  const text = JSON.stringify({ ...second, data: { ...second.data, final_reply_hint: emptyReplyCue } })
  const bytes = Buffer.byteLength(text)
  return bytes <= MAX_OUTPUT_BYTES ? { ...latest, text, bytes } : latest
}

/** Measure the native model input and fingerprint it with only the approved cue removed. */
export function verifyProductionEmptyReplyContext(options, expectedCues) {
  const snapshots = options.messages.filter(message => message.source?.kind === 'runtime-context')
    .map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
  assert.ok(snapshots.length)
  const count = value => value.split(emptyReplyCue).length - 1
  assert.equal(snapshots.reduce((total, value) => total + count(value), 0), expectedCues)
  assert.equal(count(snapshots.at(-1)), expectedCues)
  // Each isolated Web Host chooses its own loopback port.
  const original = snapshots.map(value => value.replace('\n' + emptyReplyCue, '')
    .replace(/^Current DeepSeek Harness Web GUI URL: "http:\/\/127\.0\.0\.1:\d+"\.$/gm,
      'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:<port>".'))
  assert.ok(original.every(value => !value.includes(emptyReplyCue)))
  const sha256 = value => createHash('sha256').update(value).digest('hex')
  return { cues: expectedCues, bytes: snapshots.reduce((total, value) => total + Buffer.byteLength(value), 0),
    withoutCueSha256: sha256(JSON.stringify(original)),
    systemSha256: sha256(JSON.stringify([options.system ?? '', options.messages
      .filter(message => message.role === 'system').map(message => message.content)])) }
}

/** Check the cue against the actual receipts reaching the next model request. */
export function verifyNaturalEmptyReplyStep(options, enabled) {
  const toolMessages = options.messages.filter(message => message.role === 'tool')
  const receipts = toolMessages.map(message => {
    if (message.isError || message.content.length !== 1 || message.content[0].type !== 'text') return null
    return JSON.parse(message.content[0].text)
  })
  const eligible = !options.tools?.length && receipts.length === 2 && receipts.every(isNormalEmptyKnowledgeResult)
  const { cues, bytes } = verifyProductionEmptyReplyContext(options, Number(enabled && eligible))
  return { eligible, cue: cues === 1, runtimeContextBytes: bytes,
    statuses: receipts.map(receipt => receipt?.status ?? 'tool_error') }
}
