import { boundedJson, hasJsonBody, projectIdPattern, reply, timestamp } from './timeline.ts'
import { recordUsage } from '../../usage-client.mjs'

export const EVENT_DETAIL_PATH = '/api/memoryhub/event-detail'
export const EVENT_SOURCE_PATH = '/api/memoryhub/event-source'
export const EVENT_USAGE_PATH = '/api/memoryhub/event-usage'
export const EVENT_VECTOR_INDEX_PATH = '/api/memoryhub/event-vector-index'
export const EVENT_METADATA_PATH = '/api/memoryhub/event-metadata'
export const EVENT_LIFECYCLE_PATH = '/api/memoryhub/event-lifecycle'
export const EVENT_DELETE_PATH = '/api/memoryhub/event-delete'
export const EVENT_ARCHIVE_PATH = '/api/memoryhub/event-archive-destination'
export const EVENT_WRITE_PATHS = [EVENT_METADATA_PATH, EVENT_LIFECYCLE_PATH, EVENT_DELETE_PATH] as const
const eventReadSuffix = new Map([
  [EVENT_DETAIL_PATH, ''], [EVENT_SOURCE_PATH, '/source-page'], [EVENT_USAGE_PATH, '/usage'],
  [EVENT_VECTOR_INDEX_PATH, '/vector-index'],
])
export const EVENT_READ_PATHS = [...eventReadSuffix.keys()]
const metadataFields = ['event_type', 'tags', 'retained']
const MAX_EVENT_WRITE_BYTES = 64 * 1024
const sourceTypes = ['user/message', 'assistant/message', 'tool/call', 'tool/result']
const summaryLists = ['facts', 'decisions', 'suggestions', 'hypotheses', 'next_steps']
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const nonnegative = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const usageKinds = ['search_hit', 'summary_read', 'source_read', 'checkpoint_reference', 'user_view']

function eventDetail(page: any) {
  const { title, event_type, status, phase, retained, tags, summary, updated_at } = page
  if (typeof title !== 'string' || typeof event_type !== 'string' || !['active', 'released'].includes(status)
    || !['open', 'sealed'].includes(phase) || typeof retained !== 'boolean' || !strings(tags)
    || !timestamp(updated_at)) {
    throw new Error('Invalid archived event metadata')
  }
  const metadata = { title, event_type, status, phase, retained, tags, updated_at }
  if (phase === 'open' && summary === null) return { ...metadata, summary: null }
  if (phase !== 'sealed' || !summary || typeof summary.goal !== 'string' || typeof summary.outcome_detail !== 'string'
    || !['completed', 'incomplete', 'unverified'].includes(summary.outcome)
    || !summaryLists.every(key => strings(summary[key]))) throw new Error('Invalid sealed summary')
  return { ...metadata, summary: {
    goal: summary.goal, outcome: summary.outcome, outcome_detail: summary.outcome_detail,
    ...Object.fromEntries(summaryLists.map(key => [key, summary[key]])),
  } }
}

function eventCommand(value: any, path: string) {
  const version = value?.expected_updated_at
  if (!timestamp(version) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(version)) {
    return null
  }
  const fieldCount = Object.keys(value).length
  if (path === EVENT_DELETE_PATH) return fieldCount === 1 ? { method: 'DELETE' as const, version } : null
  if (fieldCount !== 2) return null
  if (path === EVENT_LIFECYCLE_PATH) {
    const { action } = value
    if (action !== 'release' && action !== 'reactivate') return null
    return { method: 'POST' as const, version, action, expectedStatus: action === 'release' ? 'released' : 'active' }
  }
  const changes = value?.changes
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null
  const fields = Object.keys(changes)
  if (!fields.length || fields.some(key => !metadataFields.includes(key))) return null
  const { event_type, tags, retained } = changes
  if (('event_type' in changes && (typeof event_type !== 'string' || !event_type.trim()
    || Array.from(event_type.trim()).length > 64))
    || ('tags' in changes && (!strings(tags) || tags.some(tag => !tag.trim())))
    || ('retained' in changes && typeof retained !== 'boolean')) return null
  return { method: 'PATCH' as const, version, changes }
}

/** Read eligible owners without workspace paths. Only the user-selected ID may be submitted. */
export async function serveArchiveCorrection(request: Request, backend: URL, libraryId: string) {
  const query = new URL(request.url).searchParams
  const eventId = query.get('event_id')
  if (query.size !== 2 || query.get('library_id') !== libraryId || !eventId || !projectIdPattern.test(eventId)) {
    return reply({ state: 'invalid-query' }, 400)
  }
  const moving = request.method === 'POST'
  let command
  if (moving) {
    try {
      const body = await boundedJson(request, 4096)
      if (!body || typeof body !== 'object' || Object.keys(body).some(key => !['library_id', 'expected_updated_at', 'seal_current'].includes(key))
        || ('seal_current' in body && body.seal_current !== true) || typeof body.library_id !== 'string'
        || !projectIdPattern.test(body.library_id) || body.library_id === libraryId
        || !timestamp(body.expected_updated_at) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(body.expected_updated_at)) {
        return reply({ state: 'invalid-action' }, 400)
      }
      command = { library_id: body.library_id, expected_updated_at: body.expected_updated_at,
        ...(body.seal_current && { seal_current: true }) }
    } catch { return reply({ state: 'invalid-action' }, 400) }
  }
  const target = new URL(`/libraries/${libraryId}/events/${eventId}/archive-destination${moving ? '' : 's'}`, backend)
  try {
    const response = await fetch(target, { redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(4000)]),
      ...(command && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404) return reply({ state: 'event-unavailable' }, 404)
      if (response.status === 409) return reply({ state: 'move-conflict' }, 409)
      return reply({ state: 'unavailable' }, 503)
    }
    const value = await boundedJson(response)
    if (command) {
      if (value?.id !== eventId || value.project_id !== command.library_id || value.phase !== 'sealed') {
        throw new Error('Unexpected moved event')
      }
      return reply({ event_id: eventId, library_id: command.library_id })
    }
    if (!Array.isArray(value?.destinations)) throw new Error('Missing archive destinations')
    const seen = new Set<string>()
    const destinations = value.destinations.map(({ id, name, kind, preferred }) => {
      if (typeof id !== 'string' || !projectIdPattern.test(id) || seen.has(id) || id === libraryId
        || typeof name !== 'string' || !name.trim() || typeof preferred !== 'boolean'
        || !['project', 'chat', 'custom'].includes(kind)) throw new Error('Unexpected archive destination')
      seen.add(id)
      return { id, name, kind, preferred }
    })
    return reply({ destinations })
  } catch { return reply({ state: 'unavailable' }, 503) }
}

/** Forward only known event commands to the Host's configured project. */
export async function serveEventWrite(request: Request, backend: URL, projectId: string, libraryScope = false) {
  const { pathname, searchParams: query } = new URL(request.url)
  if (!EVENT_WRITE_PATHS.some(path => path === pathname)) return reply({ state: 'invalid-query' }, 400)
  const eventId = query.get('event_id')
  if (query.size !== (libraryScope ? 2 : 1) || !eventId || !projectIdPattern.test(eventId)
    || libraryScope && query.get('library_id') !== projectId) return reply({ state: 'invalid-query' }, 400)
  if (!hasJsonBody(request)) return reply({ state: 'json-required' }, 415)
  let payload
  const invalidState = pathname === EVENT_METADATA_PATH ? 'invalid-metadata' : 'invalid-action'
  try {
    payload = eventCommand(await boundedJson(request, MAX_EVENT_WRITE_BYTES), pathname)
  } catch (error) {
    return error instanceof RangeError ? reply({ state: 'too-large' }, 413) : reply({ state: invalidState }, 400)
  }
  if (!payload) return reply({ state: invalidState }, 400)

  const actionPath = payload.method === 'POST' ? '/' + payload.action : ''
  const target = new URL(`/${libraryScope ? 'libraries' : 'projects'}/${projectId}/events/${eventId}${actionPath}`, backend)
  target.searchParams.set('expected_updated_at', payload.version)
  try {
    const response = await fetch(target, {
      method: payload.method,
      ...(payload.method === 'PATCH' && {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload.changes),
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(3000)]), redirect: 'error', cache: 'no-store',
    })
    if (payload.method === 'DELETE' && response.status === 204) {
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
    }
    if (payload.method === 'DELETE' || response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 404) return reply({ state: 'event-unavailable' }, 404)
      if (response.status === 409) return reply({ state: 'event-changed' }, 409)
      if (response.status === 422) return reply({ state: invalidState }, 400)
      return reply({ state: 'unavailable' }, 503)
    }
    const event = await boundedJson(response)
    if (event?.project_id !== projectId || event.id !== eventId
      || (payload.method === 'POST' && event.status !== payload.expectedStatus)) {
      throw new Error('Unexpected event write response')
    }
    return reply(eventDetail(event))
  } catch {
    return reply({ state: 'unavailable' }, 503)
  }
}

function eventSource(page: any, recordOffset: number, textOffset: number) {
  const { next } = page
  if (!Array.isArray(page.records) || page.records.length > 12
    || (next !== null && (!nonnegative(next?.record_offset) || !nonnegative(next?.text_offset)
      || next.record_offset < recordOffset || (next.record_offset === recordOffset && next.text_offset <= textOffset)))) {
    throw new Error('Invalid source page or non-advancing continuation')
  }
  const records = page.records.map(record => {
    const { session_id, event_seq, event_type, occurred_at, text, text_offset, total_chars } = record
    if (typeof session_id !== 'string' || !session_id.length || !nonnegative(event_seq) || !sourceTypes.includes(event_type)
      || !timestamp(occurred_at) || typeof text !== 'string' || !text.length || !nonnegative(text_offset)
      || !nonnegative(total_chars) || text_offset + Array.from(text).length > total_chars) {
      throw new Error('Invalid archived text excerpt')
    }
    const recordId = record.record_id
    if (recordId !== undefined && (typeof recordId !== 'string' || !projectIdPattern.test(recordId))) {
      throw new Error('Invalid archived record identity')
    }
    return { session_id, event_seq, event_type, occurred_at, text, text_offset, total_chars,
      ...(recordId && { record_id: recordId }) }
  })
  return { records, next: next && { record_offset: next.record_offset, text_offset: next.text_offset } }
}

function eventUsage(page: any) {
  function counts(value: any) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid usage counts')
    return Object.fromEntries(usageKinds.flatMap(kind => nonnegative(value[kind]) ? [[kind, value[kind]]] : []))
  }
  if (!Array.isArray(page.recent) || page.recent.length > 20) throw new Error('Invalid usage history')
  const recent = page.recent.map(({ kind, session_id, observed_at, submitted_at }) => {
    if (!usageKinds.includes(kind) || !timestamp(observed_at) || (submitted_at !== null && !timestamp(submitted_at))
      || (kind === 'user_view' ? session_id !== null : typeof session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,255}$/.test(session_id))) {
      throw new Error('Invalid usage history entry')
    }
    return { kind, session_id, observed_at, submitted_at }
  })
  return { counts: counts(page.counts), submitted_counts: counts(page.submitted_counts), recent }
}

function eventVectorIndex(page: any) {
  const { state, failure_stage } = page
  if (!['not_registered', 'pending', 'failed', 'ready'].includes(state)
    || (failure_stage !== null && (state !== 'failed' || !['embedding', 'chroma_write', 'chroma_verify'].includes(failure_stage)))) {
    throw new Error('Invalid vector index status')
  }
  return { state, failure_stage }
}

/** Query parameters can identify an event and cursor, never its owning project or an upstream path. */
export async function serveEventRead(request: Request, backend: URL, projectId: string, usageAudit = false, libraryScope = false) {
  const url = new URL(request.url)
  const suffix = eventReadSuffix.get(url.pathname)
  if (suffix === undefined) return reply({ state: 'invalid-query' }, 400)
  const detail = url.pathname === EVENT_DETAIL_PATH
  const source = url.pathname === EVENT_SOURCE_PATH
  const keys = [...url.searchParams.keys()]
  const allowed = ['event_id']
  if (libraryScope) {
    if ((suffix !== '' && suffix !== '/source-page') || url.searchParams.get('library_id') !== projectId) {
      return reply({ state: 'invalid-query' }, 400)
    }
    allowed.push('library_id')
  }
  if (source) allowed.push('record_offset', 'text_offset')
  if (detail) allowed.push('view_id')
  const eventId = url.searchParams.get('event_id')
  const viewId = url.searchParams.get('view_id')
  const record = url.searchParams.get('record_offset') ?? '0', text = url.searchParams.get('text_offset') ?? '0'
  if (!eventId || !projectIdPattern.test(eventId) || keys.length !== new Set(keys).size
    || keys.some(key => !allowed.includes(key)) || !/^\d{1,7}$/.test(record) || !/^\d{1,10}$/.test(text)
    || Number(text) > 1_000_000_000 || (viewId !== null && !projectIdPattern.test(viewId))) {
    return reply({ state: 'invalid-query' }, 400)
  }
  const project = new URL(`/${libraryScope ? 'libraries' : 'projects'}/${projectId}`, backend)
  const target = new URL(`${project.href}/events/${eventId}${suffix}`)
  if (source) target.search = new URLSearchParams({ record_offset: record, text_offset: text }).toString()
  try {
    const response = await fetch(target, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(3000)]),
      redirect: 'error', cache: 'no-store' })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 404) return reply({ state: 'event-unavailable' }, 404)
      if (source && response.status === 422) return reply({ state: 'cursor-unavailable' }, 409)
      return reply({ state: 'unavailable' }, 503)
    }
    const page = await boundedJson(response)
    if (page?.project_id !== projectId || (detail ? page.id : page.event_id) !== eventId) {
      throw new Error('Out-of-scope event response')
    }
    if (source) return reply(eventSource(page, Number(record), Number(text)))
    if (url.pathname === EVENT_USAGE_PATH) return reply(eventUsage(page))
    if (url.pathname === EVENT_VECTOR_INDEX_PATH) return reply(eventVectorIndex(page))
    const archived = eventDetail(page)
    if (usageAudit && viewId) {
      const auditProject = new URL(`/projects/${projectId}`, backend)
      await recordUsage(auditProject, [{ kind: 'user_view', event_id: eventId, observation_id: viewId }], request.signal)
    }
    return reply(archived)
  } catch {
    return reply({ state: 'unavailable' }, 503)
  }
}
