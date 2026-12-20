import { isLibrarySessionId } from '../prompt-library-id.mjs'
import { serveSessionBinding } from '../service-bridge/src/session-libraries.ts'
import { boundedJson, projectIdPattern, reply } from '../service-bridge/src/timeline.ts'

export const archivePath = '/api/memoryhub/archive-status'
export const eventPath = '/api/memoryhub/archive-event'

/** Both entry points resolve their own target. The browser cannot choose a session for a timeline event. */
export async function serveArchiveEvent(ctx, request, control) {
  const params = new URL(request.url).searchParams
  const session = params.get('session_id'), event = params.get('event_id'), library = params.get('library_id')
  const invalid = () => reply({ state: 'invalid-query' }, 400)
  const conflict = () => reply({ state: 'event-changed' }, 409)
  const unavailable = () => reply({ state: 'unavailable' }, 503)
  if (params.size !== 2 || !projectIdPattern.test(library ?? '') || (session === null) === (event === null)
    || (session !== null ? !isLibrarySessionId(session) : !projectIdPattern.test(event))
    || !['GET', 'POST'].includes(request.method)) return invalid()
  let command
  if (request.method === 'POST') {
    try {
      command = await boundedJson(request, 512)
      if (Object.keys(command).length !== 2 || typeof command.expected_current_event_id !== 'string'
        || !projectIdPattern.test(command.expected_current_event_id) || typeof command.expected_updated_at !== 'string'
        || !Number.isFinite(Date.parse(command.expected_updated_at))) return invalid()
    } catch { return invalid() }
  }
  const origin = ctx.memoryhubLibraryBackend()
  if (!origin) return unavailable()
  const options = () => ({ signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    cache: 'no-store', redirect: 'error' })
  try {
    const path = session ? '/session-library-bindings/' + session + '/archive/progress'
      : '/libraries/' + library + '/events/' + event + '/archive-progress'
    const result = await fetch(new URL(path, origin), options())
    if (!result.ok) {
      await result.body?.cancel()
      return [404, 409].includes(result.status) ? conflict() : unavailable()
    }
    const row = await boundedJson(result)
    if (session ? row.session_id !== session || row.bound_library_id !== library
      : row.event_id !== event || row.library_id !== library) return conflict()
    const id = row.session_id, bound = row.bound_library_id
    let canClose = row.can_close === true && row.phase === 'open' && projectIdPattern.test(row.event_id)
    if (session || canClose) {
      if (!isLibrarySessionId(id) || !projectIdPattern.test(bound)) return conflict()
      const binding = await serveSessionBinding(ctx, new Request('http://localhost/?session_id=' + id), new URL(origin), true)
      if (!binding.ok || (await binding.json()).library.id !== bound) return conflict()
      const state = control(id, bound)
      canClose = canClose && ['waiting', 'archived', 'deleted'].includes(state?.phase) && !state.waiting
    }
    if (!command) return reply({ event_id: row.event_id, phase: row.phase, title: row.title,
      library_name: row.library_name, updated_at: row.updated_at, written_at: row.written_at,
      last_end_seq: row.last_end_seq, vector: row.vector, can_close: canClose })
    if (command.expected_current_event_id !== row.event_id || command.expected_updated_at !== row.updated_at) return conflict()
    if (!canClose) return reply({ state: 'pending' }, 409)
    const closed = await control.seal(id, bound, row.last_end_seq, () =>
      fetch(new URL('/session-library-bindings/' + id + '/archive/close', origin), {
        ...options(), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
      }))
    if (!closed) return reply({ state: 'pending' }, 409)
    if (!closed.ok) {
      await closed.body?.cancel()
      return [404, 409].includes(closed.status) ? conflict() : unavailable()
    }
    const sealed = await boundedJson(closed)
    if (sealed.phase !== 'sealed' || sealed.id !== row.event_id || sealed.project_id !== row.library_id) return unavailable()
    return reply({ phase: 'sealed', event_id: sealed.id })
  } catch { return unavailable() }
}

/** Resolve the desktop workspace exactly as the binding picker does, even after a rebind. */
export async function serveArchiveStatus(ctx, request, control) {
  const params = new URL(request.url).searchParams
  const id = params.get('session_id'), libraryId = params.get('library_id')
  const invalid = () => reply({ state: 'invalid-query' }, 400)
  if (params.size !== 2 || !isLibrarySessionId(id) || !projectIdPattern.test(libraryId ?? '')
    || !['GET', 'POST'].includes(request.method)) return invalid()
  let retryId
  if (request.method === 'POST') {
    try {
      const body = await boundedJson(request, 256)
      if (Object.keys(body).length !== 1 || typeof body.retryId !== 'string' || !projectIdPattern.test(body.retryId)) return invalid()
      retryId = body.retryId
    } catch { return invalid() }
  }
  const backend = ctx.memoryhubLibraryBackend()
  if (!backend) return reply({ state: 'unavailable' }, 503)
  const binding = await serveSessionBinding(ctx, new Request('http://localhost/?session_id=' + id), new URL(backend), true)
  if (!binding.ok) return binding
  if ((await binding.json()).library.id !== libraryId) return reply({ state: 'binding-conflict' }, 409)
  const result = control(id, libraryId, retryId)
  if (!result) return retryId ? reply({ state: 'stale' }, 409) : reply({ phase: 'unavailable' })
  return reply(result, retryId ? 202 : 200)
}
