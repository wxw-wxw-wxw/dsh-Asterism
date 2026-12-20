import assert from 'node:assert/strict'
import test from 'node:test'
import { knowledgeSourceScopes, selectKnowledgeSource } from '../src/knowledge-source-scope.ts'

const pg = release => ({ product: 'postgresql', release })
const go = release => ({ product: 'go', release })

test('Knowledge recognizes explicit source editions and same-product comparisons', () => {
  const examples = [
    ['按 PostgreSQL 17 的官方手册查序列回滚，再说怎么兼容 PostgreSQL 14。', [pg('17')]],
    ['查 PostgreSQL 的 17 版文档。', [pg('17')]],
    ['According to the PostgreSQL 17 documents, explain the sequence behavior.', [pg('17')]],
    ['按 `PostgreSQL 17` 文档查序列。', [pg('17')]],
    ['需要 docs for "Go 1.24"。', [go('1.24')]],
    ['查 documentation for Go v1.24', [go('1.24')]],
    ['资料版本：Go 1.24', [go('1.24')]],
    ['比较 PG 15 和 PostgreSQL v16 的索引行为', [pg('15'), pg('16')]],
    ['比较 PG 15 的索引与 PostgreSQL 16 的索引', [pg('15'), pg('16')]],
    ['PG 15 vs. 16 的索引行为', [pg('15'), pg('16')]],
    ['这段 SQL 在 PG 15 和 16 上运行。两版的结果一致吗？', [pg('15'), pg('16')]],
    ['给 PG 15 和 16 写索引 SQL。请分别说明可用选项。', [pg('15'), pg('16')]],
    ['查阅 PostgreSQL 15 和 16 的文档', [pg('15'), pg('16')]],
    ['请用 PostgreSQL 16 手册和 Gin 1.10 文档', [pg('16'), { product: 'gin', release: '1.10' }]],
    ['对比 Go 1.24 和 Go 1.25 的文档，程序运行在 Go 1.20', [go('1.24'), go('1.25')]],
  ]
  for (const [question, expected] of examples) assert.deepEqual(knowledgeSourceScopes(question), expected, question)
})

test('Knowledge keeps runtime versions, cross-product mentions and counts out of the source scope', () => {
  for (const question of [
    '查 Gin 文档解释中间件顺序。程序运行在 Go 1.20，能兼容吗？',
    'Can the Gin middleware run on Go 1.20?',
    '我在 PostgreSQL 17 上运行，怎么提高迁移速度？',
    '我同时安装了 PostgreSQL 15 和 16',
    'Go 1.25 和 gin v1.11.0',
    '不用查 Go 1.20 的文档，按 Gin 指南查中间件',
    '不用查「Go 1.20」的文档，按 Gin 指南查中间件',
    '不用查 Go 1.20 和 Go 1.21 文档，按 Gin 指南查中间件',
    'PostgreSQL 17 和 3 个 worker 怎么协作？',
    '看 PostgreSQL 文档第 17 行',
    'WaitGroup.Go 2 steps',
  ]) assert.deepEqual(knowledgeSourceScopes(question), [], question)
})

test('The tool honors the user scope even when the model proposes a different edition', () => {
  assert.equal(selectKnowledgeSource([], 'go', '1.20'), undefined)
  assert.deepEqual(selectKnowledgeSource([pg('17')], undefined, undefined), pg('17'))
  assert.equal(selectKnowledgeSource([pg('17')], 'go', '1.20'), null)
  assert.equal(selectKnowledgeSource([pg('17'), pg('16')], undefined, undefined), null)
  assert.deepEqual(selectKnowledgeSource([pg('17'), pg('16')], 'PG', '16'), pg('16'))
})
