import assert from 'node:assert/strict'
import { knowledgeSourceScopes } from '../plugins/memory-tools/src/knowledge-source-scope.ts'

// New pairings of existing, independently scored facts. No reference queries are provided.
const pairs = [
  ['Go 的 WaitGroup.Add 能减计数吗，降到零和负数各有什么结果？Gin 的 CustomRecovery 示例用了什么状态码，如何终止处理？', 'f-g06', 'f-i03'],
  ['PostgreSQL 的 DISTINCT ON 和 ORDER BY 最左侧有什么约束？Go 的 sync.Pool 能保证对象一直在吗？', 'f-p09', 'f-g11'],
  ['Gin 的 SkipPaths 在日志示例里怎么设置和挂载？Go 的 CancelFunc 会等任务结束吗，能并发调用吗？', 'f-i02', 'f-g02'],
  ['Go 的 SetMaxIdleConns 默认空闲数是多少，设零后呢？PostgreSQL 的 FOR KEY SHARE 会阻止哪些修改和删除？', 'f-g13', 'f-p03'],
  ['Gin 的 AsciiJSON 对非 ASCII 字符怎么处理？PostgreSQL 的 NOWAIT 与 SKIP LOCKED 各怎么处理行锁，表锁呢？', 'f-i07', 'f-p08'],
  ['PostgreSQL 的 advisory lock 在会话级和事务级遇到回滚各会怎样，能手动释放吗？Go 的 RWMutex.RLock 在写者等待时会怎样，能递归读锁吗？', 'f-p11', 'f-g12'],
  ['Go 取消任务后要等工作结束吗？PostgreSQL 多个对象的加锁顺序应该怎么安排才能减少死锁？', 'f-x05'],
  ['Go 线上 SetMaxOpenConns 实际生效多少？Gin 生产环境的可信代理白名单具体是什么？', 'f-g10', 'f-i10'],
]

export function gapCases(manifest) {
  const get = id => manifest.cases.find(item => item.id === id)
  assert.equal(manifest.suite, 'asterism-rag-formal-v1')
  return [...pairs.map(([question, ...ids], i) => ({
    id: 'pair-' + (i + 1), split: 'recombined', question, queries: [],
    claims: ids.flatMap(id => get(id).claims),
  })), ...['f-x01', 'f-x02', 'f-x07', 'f-x08'].map(id => ({ ...get(id), queries: [] }))]
}

// Recognize only two independently worded questions with explicit technical literals.
// This planner sees neither the case ID nor the expected answer, files or line numbers.
export function sourceClues(question) {
  if (knowledgeSourceScopes(question).length || /兼容|运行在|生产|线上|部署|只查|仅查|不要|必含|必须包含|must include/i.test(question)) return []
  const parts = question.split(/[？?；;。\n]/).map(s => s.trim()).filter(Boolean)
  if (parts.length !== 2) return []
  const clues = []
  for (const part of parts) {
    const products = [...part.matchAll(/\b(Go|PostgreSQL|Gin)\b/gi)]
    if (products.length !== 1) return []
    const product = products[0][1].toLowerCase()
    const body = part.replace(products[0][0], '')
    const literal = product === 'postgresql'
      ? /\b[A-Za-z]{2,}(?: [A-Za-z]{2,}){1,5}\b|\b[A-Z]{4,}\b/.exec(body)
      : /\b(?:[a-zA-Z]\w*\.)+[A-Z]\w*\b|\b[A-Z][a-z]+[A-Z]\w*\b/.exec(body)
    if (!literal) return []
    clues.push({ product, query: literal[0] })
  }
  return clues[0].product !== clues[1].product ? clues : []
}

export function gapSearch(question, firstCalls, results) {
  const clues = sourceClues(question)
  if (!clues.length || firstCalls.length !== results.length || results.some(r => r.error)) return
  const settled = results.map(r => ({ id: r.id, ...JSON.parse(r.text) }))
    .filter(r => r.status !== 'waiting_for_first_search_result')
  if (settled.length !== 1 || settled[0].status !== 'ok') return
  const args = firstCalls.find(call => call.id === settled[0].id)?.args
  if (!args || args.required_terms || args.source_product || args.source_release || args.mode === 'vector') return
  const hits = settled[0].data?.matches ?? []
  const products = new Set(hits.map(hit => hit.source_product))
  if (products.size !== 1 || !clues.some(item => products.has(item.product))) return
  const missing = clues.find(item => !products.has(item.product))
  if (missing.query.toLowerCase() === args.query.trim().toLowerCase()) return
  return { query: missing.query, mode: 'keyword' }
}
