import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { isLibrarySessionId } from '../../prompt-library-id.mjs'
import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { boundedJson, hasJsonBody, projectIdPattern, reply } from './timeline.ts'

export const ME_ITEMS = '/api/memoryhub/me-items'
export const ME_SOURCE = '/api/memoryhub/me-source'
export const ME_ACCESS = '/api/memoryhub/me-access'
export const ME_SUGGESTIONS = '/api/memoryhub/me-suggestions'

export async function serveMe(request: Request, backend: URL, ctx?: Context) {
  const { pathname, searchParams: params } = new URL(request.url)
  let target: URL
  try {
    if (pathname === ME_ACCESS) {
      const id = params.get('session_id')
      if (!ctx || params.size !== 1 || !id || !isLibrarySessionId(id)) return reply({ state: 'invalid-query' }, 400)
      const sid = SessionId(id)
      const header = ctx.sessions.get(sid)?.header ?? (await ctx.sessionPersistence.stat(sid))?.header
      if (header?.id !== sid || !header.cwd || header.origin === 'subagent') return reply({ state: 'session-unavailable' }, 404)
      const binding = await fetch(new URL(`/session-library-bindings/${id}`, backend), {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(3000)]), redirect: 'error', cache: 'no-store',
      })
      if (!binding.ok) {
        await binding.body?.cancel()
        return reply({ state: 'session-unavailable' }, binding.status === 404 ? 404 : 503)
      }
      const scope = await boundedJson(binding, 8192)
      if (scope.session_id !== id || canonicalWorkspace(scope.workspace_root) !== canonicalWorkspace(header.cwd)) {
        return reply({ state: 'binding-conflict' }, 409)
      }
      target = new URL(`/me/sessions/${id}`, backend)
    } else if (pathname === ME_SUGGESTIONS) {
      const id = params.get('id'), action = params.get('action')
      if (request.method === 'GET' && params.size === 0) target = new URL('/me/suggestions', backend)
      else if (request.method === 'POST' && params.size === 2 && id && projectIdPattern.test(id)
        && (action === 'accept' || action === 'dismiss')) target = new URL(`/me/suggestions/${id}/${action}`, backend)
      else return reply({ state: 'invalid-query' }, 400)
    } else {
      const id = params.get('id'), before = params.get('before')
      const validId = (value: string | null) => value !== null && /^\d{1,15}$/.test(value) && Number(value) > 0
      if (pathname === ME_SOURCE && params.size === 1 && validId(id)) {
        target = new URL(`/me/items/${id}/source`, backend)
      } else if (pathname === ME_ITEMS && request.method === 'POST' && params.size === 1 && validId(id)) {
        target = new URL(`/me/items/${id}`, backend)
      } else if (pathname === ME_ITEMS && (params.size === 0 || request.method === 'GET' && params.size === 1 && validId(before))) {
        target = new URL('/me/items', backend)
        if (before) target.searchParams.set('before', before)
      } else return reply({ state: 'invalid-query' }, 400)
    }
    let body: string | undefined
    if (request.method !== 'GET') {
      if (!hasJsonBody(request)) return reply({ state: 'json-required' }, 415)
      try { body = JSON.stringify(await boundedJson(request, 8192)) }
      catch { return reply({ state: 'invalid-body' }, 400) }
    }
    const response = await fetch(target, { method: request.method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(4000)]),
      ...(body !== undefined && { body, headers: { 'Content-Type': 'application/json' } }),
    })
    if (response.status === 204) return new Response(null, { status: 204 })
    if (!response.ok) {
      await response.body?.cancel()
      return reply({ state: 'request-unavailable' }, [404, 409, 422].includes(response.status) ? response.status : 503)
    }
    return reply(await boundedJson(response), response.status)
  } catch { return reply({ state: 'unavailable' }, 503) }
}
