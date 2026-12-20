import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

/** Restrict the evaluation backend to the current prompt and its allowed searches. */
export async function openVectorToolProxy(backendUrl, currentCase, { live = false, maxSearches = 1, topK = 1, rewrite = false } = {}) {
  const pendingScaleSearches = new Set()
  const server = createServer(async (request, response) => {
    let finishScaleSearch
    try {
      const target = new URL(request.url, backendUrl)
      if (target.origin !== new URL(backendUrl).origin || request.method !== 'GET') {
        response.writeHead(403).end(); return
      }
      const parts = target.pathname.split('/')
      const sessionId = parts[1] === 'knowledge' ? parts[3] : parts[2]
      const active = currentCase(sessionId)
      if (!active) { response.writeHead(403).end(); return }
      const binding = `/session-library-bindings/${active.sessionId}`
      const prompt = `/knowledge/sessions/${active.sessionId}/prompts/${active.requestId}`
      const searching = target.pathname === prompt + '/search'
      if (target.pathname !== binding && target.pathname !== prompt && !searching) {
        response.writeHead(403).end(); return
      }
      const query = target.searchParams.get('q')
      const probes = active.toolProbes
      if (searching && (!query || (probes ? probes.length >= maxSearches : query !== active.searchQuery || active.toolProbe))) {
        response.writeHead(422).end(); return
      }
      if (searching && rewrite && (probes.length === 0 ? query !== active.searchQuery
        : active.requests.length !== 2 || query === active.searchQuery
          || probes[0].httpStatus !== 200 || probes[0].lexicalMode !== 'empty' || probes[0].lexicalMatches !== 0)) {
        response.writeHead(422).end(); return
      }
      const probe = searching ? { query, injected: false } : null
      if (probe) {
        if (probes) probes.push(probe)
        else active.toolProbe = probe
      }
      const sqliteCoverage = active.arm === 'keyword_sqlite_scale'
      const liveCoverage = searching && (active.arm === 'keyword_coverage_live' || sqliteCoverage)
      if (liveCoverage) {
        const languageHints = target.searchParams.get('language_hints')
        target.pathname = `/__knowledge_keyword_eval/${active.sessionId}/${active.requestId}`
        target.search = new URLSearchParams({ q: query }).toString()
        if (sqliteCoverage && languageHints === 'true') target.searchParams.set('language_hints', languageHints)
      }
      if (sqliteCoverage && searching) {
        probe.startedAtMs = performance.now()
        let resolve
        const pending = new Promise(done => { resolve = done })
        pendingScaleSearches.add(pending)
        finishScaleSearch = () => {
          probe.finishedAtMs = performance.now()
          pendingScaleSearches.delete(pending)
          resolve()
        }
      }
      if (sqliteCoverage && searching && active.forcedDelayMs) await delay(active.forcedDelayMs)
      if (response.destroyed) return
      const upstream = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(sqliteCoverage ? 12000 : 3000) })
      if (!probe) {
        response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(await upstream.text()); return
      }
      const data = await upstream.json()
      // Preserve the real tool's translation hints when the agent is choosing its own queries.
      if ((!probes || rewrite) && !sqliteCoverage) delete data.language_hints
      probe.httpStatus = upstream.status
      probe.lexicalMatches = liveCoverage ? data.lexical?.matches : data.matches?.length ?? null
      probe.lexicalMode = liveCoverage ? data.lexical?.mode : data.retrieval?.mode
      if (liveCoverage && upstream.ok) {
        probe.coverage = data.coverage
        if (sqliteCoverage) {
          probe.lexicalMs = data.lexical?.search_ms
          probe.combinedMs = data.combined_ms
          probe.languageHints = data.language_hints
        }
        if (data.retrieval?.mode === 'multi_term_coverage') {
          probe.coverageCitations = data.matches.map(hit => hit.citation_id)
          delete data.retrieval
        }
        // Ranking diagnostics belong in the evaluation report, outside the model input.
        delete data.lexical
        delete data.coverage
        delete data.combined_ms
      }
      if (rewrite) probe.citations = data.matches?.map(hit => hit.citation_id) ?? []
      if (active.arm === 'keyword_coverage' && upstream.ok && ['empty', 'single_term'].includes(probe.lexicalMode)) {
        const verified = await Promise.all(active.coveragePassages.map(passage => readCurrentCandidate(backendUrl, passage)))
        if (currentCase(sessionId) === active && verified.length === 3 && verified.every(Boolean)) {
          data.matches = verified
          delete data.retrieval
          probe.coverageCitations = verified.map(hit => hit.citation_id)
        }
      }
      if (active.arm === `vector_top${topK}` && upstream.ok && probe.lexicalMatches === 0 && probe.lexicalMode === 'empty') {
        const ranked = live ? await findLiveCandidates(backendUrl, active, probe, topK) : [active.passage].filter(Boolean)
        const verified = (await Promise.all(ranked.map(async passage => {
          const source = await readCurrentCandidate(backendUrl, passage)
          return source && { ...source, cosine: passage.cosine }
        }))).filter(Boolean)
        if (verified.length && currentCase(sessionId) === active) {
          if (topK > 1) probe.candidates = verified
          else if (probes) probe.candidate = verified[0]
          else active.passage = verified[0]
          data.matches = verified.map(({ cosine, ...source }) => ({ ...source, retrieval_mode: 'vector_candidate' }))
          delete data.retrieval
          probe.injected = true
        }
      }
      response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    } catch {
      if (!response.headersSent) response.writeHead(503)
      response.end()
    } finally {
      finishScaleSearch?.()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`,
    async drainScaleSearches() { await Promise.all([...pendingScaleSearches]) },
    close() { server.closeAllConnections(); server.close() } }
}

async function findLiveCandidates(backendUrl, active, probe, topK) {
  const url = new URL(`/__knowledge_vector_eval/${active.sessionId}/${active.requestId}`, backendUrl)
  url.searchParams.set('q', probe.query)
  if (topK > 1) url.searchParams.set('top_k', String(topK))
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  probe.vectorStatus = response.status
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Runtime vector query failed')
  }
  const { candidate, candidates, search_ms } = await response.json()
  const ranked = topK === 1 ? [candidate].filter(Boolean) : candidates
  if (!Number.isFinite(search_ms) || !Array.isArray(ranked) || ranked.length > topK
    || ranked.some(hit => !hit || typeof hit.citation_id !== 'string' || !Number.isFinite(hit.cosine))
    || new Set(ranked.map(hit => hit.citation_id)).size !== ranked.length) {
    throw new Error('Runtime vector response is invalid')
  }
  probe.vectorSearchMs = search_ms
  return ranked
}

async function readCurrentCandidate(backendUrl, passage) {
  const origin = new URL(`/knowledge/sources/${passage.document_id}/${passage.version}/${passage.chunk}`, backendUrl)
  const latest = await fetch(origin, { redirect: 'error', signal: AbortSignal.timeout(2000) })
  if (!latest.ok) {
    await latest.body?.cancel()
    return undefined
  }
  const candidate = await latest.json()
  if (candidate.is_current && candidate.citation_id === passage.citation_id && candidate.text === passage.text) return candidate
}
