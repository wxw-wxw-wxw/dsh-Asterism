import assert from 'node:assert/strict'
import test from 'node:test'
import { targetedQuery } from './knowledge-gap-replay.mjs'

test('targeted replay accepts one focused query and rejects repeats or missing rationale', () => {
  const previous = [{ query: 'PostgreSQL 17 MERGE' }, { query: 'READ committed' }]
  const rationale = 'Locate the PostgreSQL 16 syntax'
  assert.deepEqual(targetedQuery({ query: ' PostgreSQL 16 MERGE ', missing_evidence: rationale }, previous),
    { query: 'PostgreSQL 16 MERGE', missingEvidence: rationale })
  assert.equal(targetedQuery({ query: 'MERGE ＰｏｓｔｇｒｅＳＱＬ 17', missing_evidence: rationale }, previous), null)
  assert.equal(targetedQuery({ query: 'READ committed committed', missing_evidence: rationale }, previous), null)
  assert.equal(targetedQuery({ query: 'PostgreSQL 16 MERGE', missing_evidence: 'none' }, previous), null)
  assert.equal(targetedQuery({ query: 'word '.repeat(13), missing_evidence: rationale }, previous), null)
})
