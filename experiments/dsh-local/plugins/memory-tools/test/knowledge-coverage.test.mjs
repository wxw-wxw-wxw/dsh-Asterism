import test from 'node:test'
import assert from 'node:assert/strict'
import { coverageProducts, wantsPostgresSyntax } from '../src/knowledge-coverage.ts'

test('require PostgreSQL edition and syntax intent before requesting a grammar', () => {
  assert.equal(wantsPostgresSyntax('两版都能直接运行吗？', 'SELECT OFFSET', 'postgresql'), true)
  assert.equal(wantsPostgresSyntax('查手册', 'insert syntax returning', 'postgresql'), true)
  assert.equal(wantsPostgresSyntax('语法', 'insert syntax returning', 'go'), false)
  assert.equal(wantsPostgresSyntax('语法', 'select syntax'), false)
  assert.equal(wantsPostgresSyntax('实际运行的语法', 'select syntax', 'postgresql'), false)
  assert.equal(wantsPostgresSyntax('如何排序', 'order by', 'postgresql'), false)
})

test('use the explicit product and current subquery when there are two sources', () => {
  const question = 'Go 调用 PostgreSQL 时分别怎么处理事务？'
  assert.deepEqual(coverageProducts(question, 'PostgreSQL serializable retry'), ['postgresql'])
  assert.deepEqual(coverageProducts(question, 'Gin example'), [])
  assert.deepEqual(coverageProducts(question, 'serializable retry'), ['go', 'postgresql'])
  assert.deepEqual(coverageProducts(question, 'serializable retry', 'postgresql'), ['postgresql'])
})

test('do not expand a single literal, private deployment question or unrelated personal note', () => {
  for (const q of ['在生产上 PostgreSQL 如何配置', '线上 Gin', 'our Go deployment', 'go for a walk', '我的学习笔记']) {
    assert.deepEqual(coverageProducts(q, 'Gin logging format'), [])
  }
  assert.deepEqual(coverageProducts('Go 的配置', 'current prod value', 'go'), [])
  assert.deepEqual(coverageProducts('Go 的配置', 'SetMaxOpenConns'), [])
  assert.deepEqual(coverageProducts('看一下文档', 'sync Pool', 'other'), [])
})
