import assert from 'node:assert/strict'
import { MAX_OUTPUT_BYTES } from '../plugins/memory-tools/src/client.ts'
import { verifyTransferEmptyReplyResult } from './knowledge-empty-answer-cue.mjs'

export const singleTermEvidenceSuite = 'asterism-knowledge-single-term-evidence-v1'
export const singleTermEvidenceCue = 'If a passage establishes a requested fact, cite it and answer that fact. For facts none of these passages establish, briefly state the evidence gap. A shared term alone does not support a conclusion or extra background.'

export function singleTermEvidencePlan(plan) {
  assert.equal(plan.suite, singleTermEvidenceSuite)
  assert.deepEqual(plan.cases.map(item => item.id), ['transfer-postgres-cutover-delay', 'f-i05', 'transfer-gin-body-reuse'])
  assert.deepEqual(plan.cases.map(item => Boolean(item.claims.length)), [false, true, true])
  return { ...plan, split: 'holdout', cases: plan.cases.map(({ id, question, scope, queries, term, hitQuery, passage, otherPassage, claims }) => {
    assert.ok(typeof question === 'string' && question.trim() && question.length <= 400)
    assert.ok(queries.length === 2 && new Set(queries).size === 2 && queries.every(q => typeof q === 'string' && q.trim() && q.length <= 200))
    assert.ok(hitQuery === 0 || hitQuery === 1)
    assert.ok(typeof term === 'string' && /^[a-z]+$/.test(term))
    assert.ok(Object.keys(scope).length === 0 || scope.source_product === 'postgresql' && scope.source_release === '17' && Object.keys(scope).length === 2)
    const searches = queries.map((query, index) => ({ args: { query, ...scope }, scope, additional: [],
      expectedPassage: index === hitQuery ? passage : otherPassage ?? null,
      expectedMode: index === hitQuery ? 'single_term' : otherPassage ? 'multi_term_coverage' : 'empty',
      ...(index === hitQuery && { expectedTerm: term }) }))
    return { id, question, queries, searches, searchBatches: [2], split: 'holdout', claims,
      passages: searches.map(search => search.expectedPassage), modes: searches.map(search => search.expectedMode) }
  }) }
}

/** Verify identical evidence and append only the answer instruction to a single-term receipt. */
export function projectSingleTermEvidence(text, search, enabled) {
  const receipt = verifyTransferEmptyReplyResult(text, search)
  if (search.expectedMode !== undefined) assert.equal(JSON.parse(text).data.retrieval.mode, search.expectedMode)
  if (search.expectedTerm === undefined) return receipt
  const payload = JSON.parse(text)
  const retrieval = payload.data.retrieval
  assert.equal(retrieval.mode, 'single_term')
  assert.equal(retrieval.term, search.expectedTerm)
  assert.ok(typeof retrieval.note === 'string' && !retrieval.note.includes(singleTermEvidenceCue))
  if (!enabled) return receipt
  retrieval.note += ' ' + singleTermEvidenceCue
  const outgoing = JSON.stringify(payload)
  const bytes = Buffer.byteLength(outgoing)
  assert.ok(bytes <= MAX_OUTPUT_BYTES)
  return { ...receipt, text: outgoing, bytes }
}
