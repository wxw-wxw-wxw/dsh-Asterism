import assert from 'node:assert/strict'
import test from 'node:test'
import { gapSearch, sourceClues } from './knowledge-source-gap.mjs'

const question = 'Go 的 sync.Once 怎么用？PostgreSQL 的 FOR KEY SHARE 有什么限制？'
const call = { id: '1', args: { query: 'sync.Once' } }
const reply = (...products) => ({ id: '1', text: JSON.stringify({ status: 'ok',
  data: { matches: products.map(source_product => ({ source_product })) } }) })

test('use only technical literals from the question and support either first product', () => {
  assert.deepEqual(gapSearch(question, [call], [reply('go')]), { query: 'FOR KEY SHARE', mode: 'keyword' })
  assert.deepEqual(gapSearch(question, [{ ...call, args: { query: 'lock' } }], [reply('postgresql')]),
    { query: 'sync.Once', mode: 'keyword' })
})

test('a waiting sibling is not a retrieved document', () => {
  const waiting = { id: '2', text: JSON.stringify({ status: 'waiting_for_first_search_result' }) }
  assert.equal(gapSearch(question, [call, { ...call, id: '2' }], [waiting, reply('go')]).query, 'FOR KEY SHARE')
})

test('no forced follow-up for ambiguous coverage or errors', () => {
  for (const results of [[], [reply()], [reply('gin')], [reply('go', 'postgresql')], [reply(undefined)],
    [{ error: true }], [{ id: '1', text: '{"status":"empty"}' }]]) {
    assert.equal(gapSearch(question, [call], results), undefined)
  }
})

test('preserve source constraints, runtime conditions, and deployment questions', () => {
  for (const prefix of ['只查', '生产', '运行在', '兼容', '必含']) assert.deepEqual(sourceClues(prefix + question), [])
  assert.deepEqual(sourceClues(question.replace('PostgreSQL', 'PostgreSQL 17 文档')), [])
  for (const args of [{ required_terms: ['x'] }, { source_product: 'go' }, { mode: 'vector' }, { query: 'FOR KEY SHARE' }]) {
    assert.equal(gapSearch(question, [{ ...call, args: { ...call.args, ...args } }], [reply('go')]), undefined)
  }
})

test('do not invent terms or treat two APIs on the same product as a source gap', () => {
  assert.deepEqual(sourceClues('Go 的锁怎么用？Gin 怎么记录日志？'), [])
  assert.deepEqual(sourceClues('Go 的 sync.Once 呢？Go 的 sync.Pool 呢？'), [])
})
