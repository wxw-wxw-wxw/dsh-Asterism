import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { openVectorToolProxy } from './knowledge-vector-tool-proxy.mjs'

test('vector tool experiment requires an authorized empty lookup and a current version', async t => {
  const passage = { document_id: 'doc', version: 1, chunk: 1, citation_id: 'doc/v1/c1', text: 'source', is_current: true }
  let status = 200, matches = [], current = true, sourceReads = 0
  const upstream = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url.startsWith('/knowledge/sources/')) {
      sourceReads++
      response.end(JSON.stringify({ ...passage, is_current: current }))
    } else {
      response.statusCode = status
      response.end(JSON.stringify({ matches, retrieval: { mode: matches.length ? 'exact' : 'empty' } }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query', passage, arm: 'lexical' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active)
  t.after(() => proxy.close())
  const route = '/knowledge/sessions/session/prompts/prompt/search?q=fixed+query'
  const search = () => fetch(proxy.url + route)

  assert.equal((await fetch(proxy.url + route.replace('/session/', '/other/'))).status, 403)
  assert.equal((await fetch(proxy.url + route.replace('fixed', 'changed'))).status, 422)
  assert.deepEqual((await (await search()).json()).matches, [])
  assert.equal(sourceReads, 0)
  assert.equal((await search()).status, 422)

  active.arm = 'vector_top1'; delete active.toolProbe; status = 404
  assert.equal((await search()).status, 404)
  assert.equal(sourceReads, 0)
  delete active.toolProbe; status = 200; matches = [{ text: 'lexical' }]
  assert.deepEqual((await (await search()).json()).matches, matches)
  assert.equal(sourceReads, 0)
  delete active.toolProbe; matches = []; current = false
  assert.deepEqual((await (await search()).json()).matches, [])
  assert.equal(sourceReads, 1)
  delete active.toolProbe; current = true
  const output = await (await search()).json()
  assert.deepEqual(output.matches, [{ ...passage, retrieval_mode: 'vector_candidate' }])
  assert.equal(sourceReads, 2)
  assert.equal(active.toolProbe.injected, true)
})

test('live vector proxy ranks the exact permitted query only after lexical search returned empty', async t => {
  const passage = { document_id: 'doc', version: 2, chunk: 1, citation_id: 'doc/v2/c1', text: 'source', is_current: true }
  const lookups = []
  let status = 200, matches = [], current = true
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/__knowledge_vector_eval/session/prompt') {
      lookups.push(url.searchParams.get('q'))
      response.end(JSON.stringify({ candidate: { ...passage, cosine: 0.7 }, search_ms: 8 }))
    } else if (url.pathname === '/knowledge/sources/doc/2/1') {
      response.end(JSON.stringify({ ...passage, is_current: current }))
    } else {
      response.statusCode = status
      response.end(JSON.stringify({ matches, retrieval: { mode: matches.length ? 'exact' : 'empty' } }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: '退款可能扣费吗？', arm: 'vector_top1' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active, { live: true })
  t.after(() => proxy.close())
  const route = '/knowledge/sessions/session/prompts/prompt/search?' + new URLSearchParams({ q: active.searchQuery })
  assert.equal((await fetch(proxy.url + route.replace('/session/', '/other/'))).status, 403)
  status = 404
  assert.equal((await fetch(proxy.url + route)).status, 404)
  delete active.toolProbe; status = 200; matches = [{ text: 'exact' }]
  assert.deepEqual((await (await fetch(proxy.url + route)).json()).matches, matches)
  assert.deepEqual(lookups, [])
  delete active.toolProbe; matches = []; current = false
  assert.deepEqual((await (await fetch(proxy.url + route)).json()).matches, [])
  assert.equal(active.passage, undefined)
  delete active.toolProbe; current = true
  const result = await (await fetch(proxy.url + route)).json()
  assert.deepEqual(result.matches, [{ ...passage, retrieval_mode: 'vector_candidate' }])
  assert.equal(active.passage.cosine, 0.7)
  assert.equal(active.toolProbe.vectorSearchMs, 8)
  assert.deepEqual(lookups, [active.searchQuery, active.searchQuery])
})

test('agent-chosen queries preserve language hints, keyword hits, and the per-case search cap', async t => {
  const candidate = { document_id: 'doc', version: 1, chunk: 1, citation_id: 'doc/v1/c1', text: '原文', is_current: true }
  const keyword = { ...candidate, chunk: 2, citation_id: 'doc/v1/c2' }
  const vectorQueries = []
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const query = url.searchParams.get('q')
    response.setHeader('content-type', 'application/json')
    if (url.pathname.startsWith('/__knowledge_vector_eval/')) {
      vectorQueries.push(query)
      response.end(JSON.stringify({ candidate: { ...candidate, cosine: 0.7 }, search_ms: 5 }))
    } else if (url.pathname.startsWith('/knowledge/sources/')) {
      response.end(JSON.stringify(candidate))
    } else {
      const matches = query === '离职账号' ? [keyword] : []
      response.end(JSON.stringify({ matches, language_hints: ['zh', 'en'], retrieval: { mode: matches.length ? 'exact' : 'empty' } }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', toolProbes: [], arm: 'vector_top1' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active, { live: true, maxSearches: 2 })
  t.after(() => proxy.close())
  const search = query => fetch(`${proxy.url}/knowledge/sessions/session/prompts/prompt/search?${new URLSearchParams({ q: query })}`)

  const first = await (await search('employee account')).json()
  assert.deepEqual(first.language_hints, ['zh', 'en'])
  assert.equal(first.matches[0].citation_id, candidate.citation_id)
  assert.deepEqual((await (await search('离职账号')).json()).matches, [keyword])
  assert.equal((await search('third query')).status, 422)
  assert.deepEqual(vectorQueries, ['employee account'])
  assert.deepEqual(active.toolProbes.map(probe => [probe.query, probe.injected]), [['employee account', true], ['离职账号', false]])

  active.arm = 'lexical'
  active.toolProbes = []
  const control = await (await search('employee account')).json()
  assert.deepEqual(control.language_hints, ['zh', 'en'])
  assert.deepEqual(control.matches, [])
  assert.deepEqual(vectorQueries, ['employee account'])
})

test('Top-2 fallback preserves rank and omits a candidate whose current version cannot be verified', async t => {
  const ranked = ['first', 'second'].map((text, index) => ({
    document_id: text, version: 1, chunk: 1, citation_id: `${text}/v1/c1`, text, cosine: 0.7 - index * 0.1,
  }))
  let stale = false, duplicate = false, vectorQueries = 0
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    response.setHeader('content-type', 'application/json')
    if (url.pathname.startsWith('/__knowledge_vector_eval/')) {
      vectorQueries++
      assert.equal(url.searchParams.get('top_k'), '2')
      response.end(JSON.stringify({ candidates: duplicate ? [ranked[0], ranked[0]] : ranked, search_ms: 5 }))
    } else if (url.pathname.startsWith('/knowledge/sources/')) {
      const { cosine, ...source } = ranked.find(hit => url.pathname.includes(hit.document_id))
      response.end(JSON.stringify({ ...source, is_current: !(stale && source.document_id === 'first') }))
    } else {
      response.end(JSON.stringify({ matches: [], retrieval: { mode: 'empty' } }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query', arm: 'vector_top2' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active, { live: true, topK: 2 })
  t.after(() => proxy.close())
  const search = () => fetch(proxy.url + '/knowledge/sessions/session/prompts/prompt/search?q=fixed+query')
  const result = await (await search()).json()
  assert.deepEqual(result.matches.map(hit => hit.citation_id), ranked.map(hit => hit.citation_id))
  assert.ok(result.matches.every(hit => hit.retrieval_mode === 'vector_candidate' && !Object.hasOwn(hit, 'cosine')))
  assert.deepEqual(active.toolProbe.candidates.map(hit => hit.cosine), ranked.map(hit => hit.cosine))
  delete active.toolProbe; stale = true
  assert.deepEqual((await (await search()).json()).matches.map(hit => hit.citation_id), ['second/v1/c1'])
  delete active.toolProbe; duplicate = true
  assert.equal((await search()).status, 503)
  assert.equal(vectorQueries, 3)
})

test('keyword rewrite requires a successful empty first query and a separate model step', async t => {
  let firstHit = true
  const upstream = createServer((request, response) => {
    const query = new URL(request.url, 'http://localhost').searchParams.get('q')
    const matches = query === 'fixed query' && !firstHit ? [] : [{ citation_id: 'clause' }]
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ matches, retrieval: { mode: matches.length ? 'exact' : 'empty' }, language_hints: ['en'] }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query',
    arm: 'keyword_rewrite', toolProbes: [], requests: [{}] }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active, { maxSearches: 2, rewrite: true })
  t.after(() => proxy.close())
  const search = query => fetch(`${proxy.url}/knowledge/sessions/session/prompts/prompt/search?${new URLSearchParams({ q: query })}`)

  assert.equal((await search('invented first query')).status, 422)
  assert.equal((await search('fixed query')).status, 200)
  active.requests.push({})
  assert.equal((await search('rewrite')).status, 422)

  firstHit = false
  active.toolProbes = []
  active.requests = [{}]
  assert.deepEqual(await (await search('fixed query')).json(), { matches: [], retrieval: { mode: 'empty' } })
  assert.equal((await search('rewrite')).status, 422)
  active.requests.push({})
  assert.equal((await search('fixed query')).status, 422)
  assert.equal((await search('rewrite')).status, 200)
  assert.deepEqual(active.toolProbes[1].citations, ['clause'])
  assert.equal((await search('third try')).status, 422)
})

test('archived keyword coverage requires a weaker result and three verified current sources', async t => {
  const ranked = [1, 2, 3].map(chunk => ({ document_id: 'doc', version: 1, chunk, citation_id: `doc/v1/c${chunk}`, text: `source ${chunk}` }))
  let mode = 'single_term', stale = false, sourceReads = 0
  const upstream = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url.startsWith('/knowledge/sources/')) {
      sourceReads++
      const hit = ranked[Number(request.url.split('/').at(-1)) - 1]
      response.end(JSON.stringify({ ...hit, is_current: !(stale && hit.chunk === 2) }))
    } else {
      response.end(JSON.stringify({ matches: [{ text: 'existing result' }], retrieval: { mode } }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query',
    arm: 'keyword_coverage', coveragePassages: ranked }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active)
  t.after(() => proxy.close())
  const search = async () => (await fetch(proxy.url + '/knowledge/sessions/session/prompts/prompt/search?q=fixed+query')).json()
  const injected = await search()
  assert.deepEqual(injected.matches.map(item => item.citation_id), ranked.map(item => item.citation_id))
  assert.equal(injected.retrieval, undefined)
  assert.equal(sourceReads, 3)
  delete active.toolProbe; stale = true
  assert.deepEqual((await search()).matches, [{ text: 'existing result' }])
  assert.equal(active.toolProbe.coverageCitations, undefined)
  assert.equal(sourceReads, 6)
  delete active.toolProbe; mode = 'exact'
  assert.equal((await search()).retrieval.mode, 'exact')
  assert.equal(sourceReads, 6)
})

test('runtime keyword coverage forwards only the fixed query and keeps ranking diagnostics out of tool output', async t => {
  const matches = [{ citation_id: 'current', text: 'current clause' }]
  const coverage = { search_ms: 1, hits: [{ citation_id: 'current', literal_terms: ['first', 'second'], soft_terms: [] }] }
  const requests = []
  const upstream = createServer((request, response) => {
    requests.push(request.url)
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ matches, retrieval: { mode: 'multi_term_coverage' }, lexical: { mode: 'empty', matches: 0 }, coverage }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query', arm: 'keyword_coverage_live' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active)
  t.after(() => proxy.close())
  const path = '/knowledge/sessions/session/prompts/prompt/search?'
  assert.equal((await fetch(proxy.url + path + 'q=wrong')).status, 422)
  assert.deepEqual(await (await fetch(proxy.url + path + 'q=fixed+query&extra=ignored')).json(), { matches })
  assert.deepEqual(requests, ['/__knowledge_keyword_eval/session/prompt?q=fixed+query'])
  assert.deepEqual(active.toolProbe.coverage, coverage)
  assert.deepEqual(active.toolProbe.coverageCitations, ['current'])
})

test('SQLite scale tool forwards language hints and keeps backend timers in the report', async t => {
  const payload = { matches: [{ citation_id: 'current' }], language_hints: ['zh', 'en'],
    retrieval: { mode: 'multi_term_coverage' }, lexical: { mode: 'empty', matches: 0, search_ms: 25 },
    coverage: { search_ms: 15 }, combined_ms: 40 }
  const requests = []
  const upstream = createServer((request, response) => {
    requests.push(request.url)
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(payload))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const active = { sessionId: 'session', requestId: 'prompt', searchQuery: 'fixed query', arm: 'keyword_sqlite_scale' }
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, () => active)
  t.after(() => proxy.close())
  const response = await fetch(proxy.url + '/knowledge/sessions/session/prompts/prompt/search?q=fixed+query&language_hints=true')
  assert.deepEqual(await response.json(), { matches: payload.matches, language_hints: payload.language_hints })
  assert.deepEqual(requests, ['/__knowledge_keyword_eval/session/prompt?q=fixed+query&language_hints=true'])
  assert.equal(active.toolProbe.lexicalMs, 25)
  assert.equal(active.toolProbe.combinedMs, 40)
  assert.deepEqual(active.toolProbe.languageHints, ['zh', 'en'])
  assert.deepEqual(active.toolProbe.coverageCitations, ['current'])
})

test('simultaneous SQLite searches resolve their own sessions and expose overlapping request intervals', async t => {
  const { promise, resolve } = Promise.withResolvers()
  const sessions = ['left', 'right']
  const cases = new Map(sessions.map(sessionId => [sessionId, {
    sessionId, requestId: `prompt-${sessionId}`, searchQuery: `query-${sessionId}`, arm: 'keyword_sqlite_scale',
  }]))
  let entered = 0
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const session = url.pathname.split('/')[2]
    if (++entered === 2) resolve()
    await promise
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      matches: [{ citation_id: session }], retrieval: { mode: 'multi_term_coverage' }, lexical: { mode: 'empty', matches: 0 },
    }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const proxy = await openVectorToolProxy(`http://127.0.0.1:${upstream.address().port}`, session => cases.get(session))
  t.after(() => proxy.close())
  const wrong = await fetch(`${proxy.url}/knowledge/sessions/left/prompts/prompt-right/search?q=query-left`)
  assert.equal(wrong.status, 403)
  const results = await Promise.all(sessions.map(async session => {
    const path = `/knowledge/sessions/${session}/prompts/prompt-${session}/search?q=query-${session}`
    return (await (await fetch(proxy.url + path, { signal: AbortSignal.timeout(3000) })).json()).matches
  }))
  await proxy.drainScaleSearches()
  assert.deepEqual(results, [[{ citation_id: 'left' }], [{ citation_id: 'right' }]])
  const probes = sessions.map(session => cases.get(session).toolProbe)
  assert.ok(Math.max(...probes.map(probe => probe.startedAtMs)) < Math.min(...probes.map(probe => probe.finishedAtMs)))
})
