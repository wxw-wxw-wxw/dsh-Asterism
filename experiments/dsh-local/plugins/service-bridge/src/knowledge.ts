import { boundedBody, boundedJson, projectIdPattern, reply } from './timeline.ts'

export const KNOWLEDGE_PATH = '/api/memoryhub/knowledge'
export const KNOWLEDGE_UPLOAD_PATH = '/api/memoryhub/knowledge-upload'
const uploadLimit = 16 * 1024 * 1024
const pdfErrors = new Set(['invalid-pdf', 'pdf-page-limit', 'pdf-vision-page-limit', 'pdf-vision-image-limit',
  'pdf-vision-key-required', 'pdf-vision-failed'])
const positiveInteger = (value: string | null): value is string => value !== null
  && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value))

/** Same-origin Host route with a fixed set of local document operations. */
export async function serveKnowledge(request: Request, backend: URL) {
  const params = new URL(request.url).searchParams
  const action = params.get('action'), id = params.get('id'), version = params.get('version')
  const chunk = params.get('chunk'), filename = params.get('filename'), term = params.get('q')?.trim()
  const startLine = params.get('start_line'), endLine = params.get('end_line')
  const product = params.get('source_product')?.trim(), release = params.get('source_release')?.trim()
  const tagged = params.has('source_product') || params.has('source_release')
  const validTag = !tagged || Boolean(product && release && product.length <= 64 && release.length <= 20)
  const sourceTag = tagged ? { source_product: product!, source_release: release! } : {}
  const clearSource = params.get('clear_source_label')
  const offset = params.get('offset') ?? '0'
  const keys = (...allowed: string[]) => params.size === new Set(params.keys()).size
    && [...params.keys()].every(key => allowed.includes(key))
  const identified = id !== null && projectIdPattern.test(id) && positiveInteger(version)
  let path: string, query: Record<string, string> = {}, body: Buffer | undefined
  if (request.method === 'GET' && action === null && keys('offset') && /^\d{1,7}$/.test(offset)) {
    path = '/documents'; query = { offset }
  } else if (request.method === 'GET' && action === 'vector-status' && keys('action')) {
    path = '/vector-status'
  } else if (request.method === 'GET' && (action === 'search' || action === 'vector-search' || action === 'ranked-documents')
    && keys('action', 'q', 'source_product', 'source_release') && term && Array.from(term).length <= 200) {
    if (!validTag) return reply({ state: 'invalid-source-release' }, 422)
    path = action === 'ranked-documents' ? '/ranked-documents' : '/search'
    query = { q: term, ...sourceTag, ...(action === 'vector-search' && { mode: 'vector' }) }
  } else if (request.method === 'GET' && action === 'source' && keys('action', 'id', 'version', 'chunk') && identified && positiveInteger(chunk)) {
    path = `/sources/${id}/${version}/${chunk}`
  } else if (request.method === 'GET' && action === 'source-location' && keys('action', 'filename', 'start_line', 'end_line', 'version')
    && filename && Array.from(filename).length <= 255 && /^[^/\\:\u0000-\u001f]+\.(?:md|txt)$/i.test(filename)
    && positiveInteger(startLine) && (endLine === null || positiveInteger(endLine)) && (version === null || positiveInteger(version))) {
    path = '/sources/by-location'; query = { filename, start_line: startLine, ...(endLine && { end_line: endLine }), ...(version && { version }) }
  } else if (request.method === 'GET' && action === 'original' && keys('action', 'id', 'version') && identified) {
    path = `/documents/${id}/original`; query = { version: version! }
  } else if (request.method === 'DELETE' && action === null && keys('id', 'version') && identified) {
    path = `/documents/${id}`; query = { expected_version: version! }
  } else if (request.method === 'POST' && action === null && keys('id', 'version', 'filename', 'source_product', 'source_release', 'clear_source_label')
    && (identified || id === null && version === null) && filename && Array.from(filename).length <= 255) {
    if (!validTag || (clearSource !== null && (clearSource !== 'true' || tagged || !identified))) {
      return reply({ state: 'invalid-source-release' }, 422)
    }
    if (!request.body || request.headers.get('content-type') !== 'application/octet-stream') return reply({ state: 'file-required' }, 415)
    try { body = await boundedBody(request.body, uploadLimit) }
    catch (error) { return error instanceof RangeError ? reply({ state: 'file-too-large' }, 413) : reply({ state: 'invalid-file' }, 400) }
    path = '/documents'; query = { filename, ...(identified && { document_id: id!, expected_version: version! }),
      ...sourceTag,
      ...(clearSource === 'true' && { clear_source_label: 'true' }) }
  } else return reply({ state: 'invalid-query' }, 400)

  try {
    const target = new URL(`/knowledge${path}`, backend)
    target.search = new URLSearchParams(query).toString()
    const response = await fetch(target, { method: request.method, cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(body ? 115_000 : 10_000)]),
      ...(body && { body, headers: { 'Content-Type': 'application/octet-stream' } }) })
    if (response.status === 204) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
    if (!response.ok) {
      if (body && filename?.toLowerCase().endsWith('.pdf') && [422, 502].includes(response.status)) {
        const failure = await boundedJson(response, 4096).catch(() => null)
        if (pdfErrors.has(failure?.detail)) return reply({ state: failure.detail }, response.status)
      } else await response.body?.cancel()
      return reply({ state: 'request-unavailable' }, [404, 409, 413, 415, 422].includes(response.status) ? response.status : 503)
    }
    if (action === 'original') {
      const disposition = response.headers.get('content-disposition')
      if (response.headers.get('content-type') !== 'application/octet-stream'
        || !disposition?.startsWith("attachment; filename*=UTF-8''")) {
        await response.body?.cancel()
        return reply({ state: 'unavailable' }, 503)
      }
      return new Response(response.body, { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
        'Content-Disposition': disposition, 'X-Content-Type-Options': 'nosniff' } })
    }
    return reply(await boundedJson(response), response.status)
  } catch { return reply({ state: 'unavailable' }, 503) }
}
