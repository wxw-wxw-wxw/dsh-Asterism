import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import { statSync } from 'node:fs'
import { basename, normalize } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { boundedJson, projectIdPattern, reply } from './timeline.ts'
import { isKnowledgePromptId, isLibrarySessionId, isPromptLibraryId } from '../../prompt-library-id.mjs'

export const SESSION_LIBRARIES_PATH = '/api/memoryhub/session-libraries'
export const LIBRARY_OVERVIEW_PATH = '/api/memoryhub/library-overview'
export const SESSION_BINDING_PATH = '/api/memoryhub/session-binding'
export const PROMPT_LIBRARIES_PATH = '/api/memoryhub/prompt-libraries'
export const PROMPT_LIBRARY_PATH = '/api/memoryhub/prompt-library'

declare module '@deepseek-ai/cordis' {
  interface Events { 'memoryhub/session-library-bound'(id: string, revision: string, libraryId?: string): void }
}

function libraryView(value: any, includeChat = false) {
  if (!projectIdPattern.test(value?.id ?? '') || typeof value.name !== 'string'
    || !['project', 'custom', ...(includeChat ? ['chat'] : [])].includes(value.kind)) throw new Error('Invalid library response')
  return { id: value.id, name: value.name, kind: value.kind }
}

function localFetch(request: Request, backend: URL, path: string, options: RequestInit = {}) {
  return fetch(new URL(path, backend), { ...options, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(4000)]) })
}

export async function serveSessionLibraries(request: Request, backend: URL, includeChat = false) {
  if (new URL(request.url).search) return reply({ state: 'invalid-query' }, 400)
  try {
    const upstream = await localFetch(request, backend, '/libraries')
    if (!upstream.ok) { await upstream.body?.cancel(); return reply({ state: 'unavailable' }, 503) }
    const rows = await boundedJson(upstream)
    if (!Array.isArray(rows)) throw new Error('Invalid library catalog')
    return reply({ libraries: rows.filter(row => includeChat || row?.kind !== 'chat').map(row => libraryView(row, includeChat)) })
  } catch { return reply({ state: 'unavailable' }, 503) }
}

// Never read a transcript to obtain a title. A missing local session may still have archived records.
async function overviewSession(ctx: Context, row: any) {
  if (typeof row?.session_id !== 'string' || !row.session_id || typeof row.bound !== 'boolean'
    || typeof row.has_records !== 'boolean' || !row.bound && !row.has_records) throw new Error('Invalid session')
  const item = { session_id: row.session_id, bound: row.bound, has_records: row.has_records,
    available: false, title: '' }
  if (!isLibrarySessionId(item.session_id)) return item
  try {
    const id = SessionId(item.session_id)
    const live = ctx.sessions.get(id)
    const header = live?.header ?? (await ctx.sessionPersistence.stat(id))?.header
    if (header?.id !== id || header.origin === 'subagent') return item
    item.available = true
    const title = live && ctx.get('sessionTitle')?.get(live)?.title
    if (typeof title === 'string') item.title = title.slice(0, 255)
  } catch { /* No matching metadata in this host. Keep the archive identity visible. */ }
  return item
}

export async function serveLibraryOverview(ctx: Context, request: Request, backend: URL) {
  const params = new URL(request.url).searchParams
  const id = params.get('library_id'), offset = params.get('offset') ?? '0'
  const writing = request.method === 'POST'
  const invalid = () => reply({ state: 'invalid-query' }, 400)
  if (!id || !projectIdPattern.test(id) || !['GET', 'POST'].includes(request.method)
    || params.size !== (params.has('offset') && !writing ? 2 : 1)
    || !/^(0|[1-9]\d{0,8})$/.test(offset)) return invalid()
  const path = '/libraries/' + id
  const failure = (status: number) => status === 409 ? reply({ state: 'name-conflict' }, 409)
    : status === 404 ? reply({ state: 'library-unavailable' }, 404)
    : status === 422 ? invalid() : reply({ state: 'unavailable' }, 503)
  let change
  if (writing) {
    try {
      change = await boundedJson(request, 8192)
      if (Object.keys(change).length !== 2 || [change.name, change.expected_name].some(
        value => typeof value !== 'string' || !value.trim() || Array.from(value).length > 255)) return invalid()
    } catch { return invalid() }
  }
  try {
    const response = await localFetch(request, backend, path, writing ? { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : {})
    if (!response.ok) { await response.body?.cancel(); return failure(response.status) }
    const library = libraryView(await boundedJson(response), true)
    if (library.id !== id) throw new Error('Library scope changed')
    if (writing) {
      if (library.kind === 'chat' || library.name !== change.name.trim()) throw new Error('Invalid rename result')
      return reply({ library })
    }
    const overview = await localFetch(request, backend, path + '/overview?limit=10&offset=' + offset)
    if (!overview.ok) { await overview.body?.cancel(); return failure(overview.status) }
    const data = await boundedJson(overview)
    const fields = ['event_count', 'open_count', 'sealed_count', 'released_count', 'turn_count',
      'record_count', 'estimated_content_bytes', 'session_count']
    if (data?.library_id !== id || !Array.isArray(data.sessions) || data.sessions.length > 10
      || fields.some(key => !Number.isSafeInteger(data[key]) || data[key] < 0)
      || data.next_offset !== null && data.next_offset !== Number(offset) + 10) throw new Error('Invalid overview')
    return reply({ library, ...Object.fromEntries(fields.map(key => [key, data[key]])),
      sessions: await Promise.all(data.sessions.map(row => overviewSession(ctx, row))), next_offset: data.next_offset })
  } catch { return failure(503) }
}

export async function servePromptLibrary(ctx: Context, request: Request, backend: URL, eventsOnly = false) {
  const params = new URL(request.url).searchParams
  const sessionId = params.get('session_id'), requestId = params.get('request_id')
  const knowledge = isKnowledgePromptId(requestId)
  if (eventsOnly && knowledge) return reply({ state: 'knowledge-policy-unavailable' }, 403)
  if (!sessionId || !isLibrarySessionId(sessionId) || !requestId || !(knowledge || isPromptLibraryId(requestId))
    || [...params.keys()].length !== 2) return reply({ state: 'invalid-query' }, 400)
  let libraryId: string
  try {
    const body = await boundedJson(request, 4096)
    if (!body || Object.keys(body).length !== 1 || typeof body.library_id !== 'string'
      || (knowledge ? body.library_id !== 'knowledge' : !projectIdPattern.test(body.library_id))) return reply({ state: 'invalid-query' }, 400)
    libraryId = body.library_id.toLowerCase()
  } catch { return reply({ state: 'invalid-query' }, 400) }
  try {
    const nativeId = SessionId(sessionId.toLowerCase())
    const header = ctx.sessions.get(nativeId)?.header ?? (await ctx.sessionPersistence.stat(nativeId))?.header
    if (header?.id !== nativeId || !header.cwd || header.origin === 'subagent') return reply({ state: 'session-unavailable' }, 404)
    const path = `/session-library-bindings/${nativeId}`
    const binding = await localFetch(request, backend, path)
    if (!binding.ok) { await binding.body?.cancel(); return reply({ state: 'unbound' }, binding.status === 404 ? 404 : 503) }
    const owner = await boundedJson(binding)
    const workspace = canonicalWorkspace(header.cwd)
    if (owner?.session_id !== nativeId || canonicalWorkspace(owner.workspace_root) !== workspace) return reply({ state: 'binding-conflict' }, 409)
    const upstream = await localFetch(request, backend, knowledge ? `/knowledge/sessions/${nativeId}/prompts/${requestId}` : `${path}/prompts/${requestId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ library_id: libraryId }),
    })
    if (!upstream.ok) {
      await upstream.body?.cancel()
      return reply({ state: 'selection-unavailable' }, [404, 409].includes(upstream.status) ? upstream.status : 503)
    }
    const result = await boundedJson(upstream)
    if (knowledge) {
      if (result?.session_id !== nativeId || result.request_id !== requestId || result.library?.id !== libraryId
        || result.library?.kind !== 'knowledge') return reply({ state: 'selection-conflict' }, 409)
      return reply({ session_id: nativeId, request_id: requestId, library: { id: libraryId, name: 'Knowledge', kind: 'knowledge' } })
    }
    const library = libraryView(result?.library, true)
    if (result.session_id !== nativeId || result.request_id !== requestId || library.id !== libraryId
      || canonicalWorkspace(result.workspace_root) !== workspace) return reply({ state: 'selection-conflict' }, 409)
    return reply({ session_id: nativeId, request_id: requestId, library })
  } catch { return reply({ state: 'unavailable' }, 503) }
}

function workspaceTitle(ctx: Context, cwd: string) {
  const same = (path: string) => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path)
  const workspace = ctx.get('workspaceRegistry')?.list().find(row => same(row.path) === same(cwd))
  const title = workspace?.title.trim() || basename(cwd)
  return !title || title === 'default-workspace' ? '默认工作区' : Array.from(title).slice(0, 255).join('')
}

/** Use the live or persisted DSH header for the workspace, never a path from the browser. */
export async function serveSessionBinding(ctx: Context, request: Request, backend: URL, desktop = false) {
  const params = new URL(request.url).searchParams, rawId = params.get('session_id')
  const options = desktop && request.method === 'GET' && params.get('options') === '1'
  if (!rawId || !isLibrarySessionId(rawId) || params.size !== (options ? 2 : 1)) return reply({ state: 'invalid-query' }, 400)
  const sessionId = SessionId(rawId.toLowerCase())
  let choice: { library_id: string } | { new_library_name: string } | { workspace_default: true } | undefined
  let expected: string | undefined
  if (request.method === 'PUT') {
    try {
      const body = await boundedJson(request, 8192)
      if (desktop && typeof body?.expected_library_id === 'string' && projectIdPattern.test(body.expected_library_id)) {
        expected = body.expected_library_id
      }
      if (!body || Object.keys(body).length !== (expected ? 2 : 1)) return reply({ state: 'invalid-query' }, 400)
      if (body.workspace_default === true) choice = { workspace_default: true }
      else if (typeof body.library_id === 'string' && projectIdPattern.test(body.library_id)) choice = { library_id: body.library_id.toLowerCase() }
      else if (typeof body.new_library_name === 'string' && body.new_library_name.trim() && Array.from(body.new_library_name.trim()).length <= 255) {
        choice = { new_library_name: body.new_library_name.trim() }
      } else return reply({ state: 'invalid-query' }, 400)
    } catch { return reply({ state: 'invalid-query' }, 400) }
  }
  let header
  try {
    header = ctx.sessions.get(sessionId)?.header ?? (await ctx.sessionPersistence.stat(sessionId))?.header
  } catch { return reply({ state: 'session-unavailable' }, 503) }
  if (header?.id !== sessionId) return reply({ state: 'session-unavailable' }, 404)
  if (header.origin === 'subagent' || (desktop || choice && 'workspace_default' in choice) && (header.origin || header.parentSession)) {
    return reply({ state: 'session-excluded' }, 404)
  }
  let workspace: string
  try {
    if (!header.cwd || !statSync(header.cwd).isDirectory()) return reply({ state: 'workspace-unavailable' }, 409)
    workspace = canonicalWorkspace(header.cwd)
  } catch { return reply({ state: 'workspace-unavailable' }, 409) }
  try {
    const selection = choice && 'workspace_default' in choice
      ? { workspace_library_name: workspaceTitle(ctx, header.cwd) } : choice
    const upstream = await localFetch(request, backend, `/session-library-bindings/${sessionId}${options ? '/options' : ''}`, choice ? {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, workspace_root: workspace, expected_library_id: expected }),
    } : {})
    if (!upstream.ok) {
      await upstream.body?.cancel()
      // Only the active composer's GET can propose enrolling an older session.
      // The native creation listener still ignores restored sessions at startup.
      if (upstream.status === 404) return reply({ state: choice ? 'library-unavailable' : 'unbound',
        can_auto_bind: !choice && !header.origin && !header.parentSession }, 404)
      if (upstream.status === 409) return reply({ state: 'binding-conflict' }, 409)
      return reply({ state: 'unavailable' }, 503)
    }
    const binding = await boundedJson(upstream)
    if (binding?.session_id !== sessionId || canonicalWorkspace(binding.workspace_root) !== workspace) {
      return reply({ state: 'binding-conflict' }, 409)
    }
    const library = libraryView(binding.library)
    if (options) {
      if (typeof binding.locked !== 'boolean' || !Array.isArray(binding.libraries)) throw new Error('Missing binding options')
      return reply({ session_id: sessionId, library, locked: binding.locked,
        libraries: binding.libraries.map(row => ({ ...libraryView(row), workspace_default: row.root_path === binding.workspace_root })) })
    }
    if (choice && binding.library.capture_enabled === true && typeof binding.library.updated_at === 'string') {
      ctx.emit('memoryhub/session-library-bound', sessionId, binding.library.updated_at, library.id)
    }
    return reply({ session_id: sessionId, library })
  } catch { return reply({ state: 'unavailable' }, 503) }
}
