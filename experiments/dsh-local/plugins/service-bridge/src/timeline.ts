export const TIMELINE_PATH = '/api/memoryhub/timeline'
const PAGE_SIZE = 20
const MAX_PAGE_BYTES = 128 * 1024
export const projectIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const states = ['all', 'active', 'released']
const orders = ['newest', 'oldest']
const channels = ['all', 'keywords', 'aliases', 'text']
const filterKeys = ['status', 'order', 'offset', 'q', 'channel', 'from_time', 'until_time', 'event_type', 'retained', 'activity']

export function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function hasJsonBody(message: Request | Response) {
  return message.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
}

export async function boundedJson(message: Request | Response, maxBytes = MAX_PAGE_BYTES) {
  if (!message.body || !hasJsonBody(message)) {
    await message.body?.cancel()
    throw new Error('Expected a JSON body')
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBody(message.body, maxBytes)))
}

export async function boundedBody(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      bytes += item.value.byteLength
      if (bytes > maxBytes) throw new RangeError('MemoryHub JSON body exceeded the byte limit')
      chunks.push(item.value)
    }
    return Buffer.concat(chunks)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value))

function validBoundary(value: string | null) {
  return value === null || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && timestamp(value))
}

/** Build the upstream URL from Host configuration and known parameters only. */
export async function serveTimeline(request: Request, backend: URL, projectId: string, libraryScope = false) {
  if (request.method === 'HEAD') return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
  const query = new URL(request.url).searchParams
  const status = query.get('status') ?? 'all', order = query.get('order') ?? 'newest'
  const offsetText = query.get('offset') ?? '0'
  const term = query.get('q')?.trim(), channel = query.get('channel')
  const from = query.get('from_time'), until = query.get('until_time')
  const eventType = query.get('event_type')?.trim(), retained = query.get('retained'), activity = query.get('activity')
  const keys = [...query.keys()]
  if (libraryScope && query.get('library_id') !== projectId) return reply({ state: 'invalid-query' }, 400)
  if (keys.length !== new Set(keys).size || keys.some(key => !filterKeys.includes(key) && !(libraryScope && key === 'library_id'))
    || !states.includes(status) || !orders.includes(order) || !/^\d{1,7}$/.test(offsetText)
    || (term !== undefined && (!term || Array.from(term).length > 200))
    || (channel !== null && !channels.includes(channel)) || !validBoundary(from) || !validBoundary(until)
    || (eventType !== undefined && (!eventType || Array.from(eventType).length > 64))
    || (retained !== null && !['true', 'false'].includes(retained)) || (activity !== null && activity !== 'true')) {
    return reply({ state: 'invalid-query' }, 400)
  }
  const offset = Number(offsetText)
  const target = new URL(`/${libraryScope ? 'libraries' : 'projects'}/${projectId}/timeline`, backend)
  const params = new URLSearchParams({ status, order, limit: String(PAGE_SIZE), offset: String(offset) })
  if (term !== undefined) params.set('q', term)
  if (channel !== null) params.set('channel', channel)
  if (from !== null) params.set('from_time', from)
  if (until !== null) params.set('until_time', until)
  if (eventType !== undefined) params.set('event_type', eventType)
  if (retained !== null) params.set('retained', retained)
  if (activity !== null) params.set('activity', activity)
  target.search = params.toString()
  try {
    const response = await fetch(target, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(3000)]),
      redirect: 'error', cache: 'no-store' })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 404) return reply({ state: 'project-unavailable' }, 404)
      if (response.status === 422) return reply({ state: 'invalid-query' }, 400)
      return reply({ state: 'unavailable' }, 503)
    }
    const page = await boundedJson(response)
    if (page?.project_id !== projectId || typeof page.project_name !== 'string'
      || !Array.isArray(page.events) || page.events.length > PAGE_SIZE
      || (page.next_offset !== null && (page.events.length !== PAGE_SIZE || page.next_offset !== offset + PAGE_SIZE))) {
      throw new Error('Invalid or out-of-scope timeline response')
    }
    const events = page.events.map(event => {
      if (event?.project_id !== projectId || typeof event.id !== 'string' || !projectIdPattern.test(event.id)
        || typeof event.title !== 'string' || typeof event.event_type !== 'string'
        || !['open', 'sealed'].includes(event.phase) || !['active', 'released'].includes(event.status)
        || (status !== 'all' && event.status !== status) || typeof event.retained !== 'boolean'
        || (eventType !== undefined && event.event_type !== eventType)
        || (retained !== null && event.retained !== (retained === 'true'))
        || !timestamp(event.created_at) || (event.occurred_start_at !== null && !timestamp(event.occurred_start_at))
        || (event.occurred_end_at !== null && !timestamp(event.occurred_end_at))) {
        throw new Error('Invalid or out-of-scope timeline event')
      }
      return { id: event.id, title: event.title, event_type: event.event_type, phase: event.phase,
        status: event.status, retained: event.retained, occurred_start_at: event.occurred_start_at,
        occurred_end_at: event.occurred_end_at, created_at: event.created_at }
    })
    const usage = activity && page.activity
    const safeUsage: Record<string, { last_used_at: string, active_days_30d: number }> = {}
    if (usage !== undefined && usage !== null) {
      if (typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid timeline activity')
      const ids = new Set(events.map(event => event.id))
      for (const [id, value] of Object.entries(usage) as [string, Record<string, any>][]) {
        if (!ids.has(id) || !timestamp(value?.last_used_at) || !Number.isInteger(value.active_days_30d)
          || value.active_days_30d < 0 || value.active_days_30d > 30) throw new Error('Invalid timeline activity')
        safeUsage[id] = { last_used_at: value.last_used_at, active_days_30d: value.active_days_30d }
      }
    }
    // The browser needs neither project paths nor raw backend objects.
    return reply({ project_name: page.project_name, events, next_offset: page.next_offset, ...(activity && { activity: safeUsage }) })
  } catch {
    return reply({ state: 'unavailable' }, 503)
  }
}
