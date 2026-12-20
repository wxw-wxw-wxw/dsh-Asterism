import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { isLibrarySessionId } from '../../prompt-library-id.mjs'
import { projectIdPattern, reply, serveTimeline, TIMELINE_PATH } from './timeline.ts'
import {
  EVENT_ARCHIVE_PATH, EVENT_DETAIL_PATH, EVENT_READ_PATHS, EVENT_SOURCE_PATH, EVENT_WRITE_PATHS,
  serveArchiveCorrection, serveEventRead, serveEventWrite,
} from './event-detail.ts'
import { startManagedBackend } from './managed-backend.ts'
import { ME_ACCESS, ME_ITEMS, ME_SOURCE, ME_SUGGESTIONS, serveMe } from './me.ts'
import { KNOWLEDGE_PATH, KNOWLEDGE_UPLOAD_PATH, serveKnowledge } from './knowledge.ts'
import { KNOWLEDGE_ANSWER_PATH, serveKnowledgeAnswer } from './knowledge-answer.ts'
import { LIBRARY_OVERVIEW_PATH, serveLibraryOverview, servePromptLibrary, serveSessionBinding, serveSessionLibraries, PROMPT_LIBRARIES_PATH, PROMPT_LIBRARY_PATH,
  SESSION_BINDING_PATH, SESSION_LIBRARIES_PATH } from './session-libraries.ts'

export const name = 'memoryhub-service-bridge'
export const inject = ['connection']
export const HEALTH_PATH = '/api/memoryhub/health'

declare module '@deepseek-ai/cordis' {
  interface Context { memoryhubLibraryBackend: () => string | undefined }
}

interface BridgeConfig {
  backendUrl?: string
  managedBackend?: boolean
  sessionLibraries?: boolean
  managementOnly?: boolean
  desktopEvents?: boolean
  timelineProjectId?: string
  usageAudit?: boolean
}

function localBackendUrl(baseUrl: string): URL {
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('MemoryHub backend must use a local HTTP origin without credentials or a path')
  }
  return url
}

/** A bounded Host-to-local-service read; no memory content crosses this bridge. */
export async function checkBackendHealth(baseUrl = 'http://127.0.0.1:8000', timeoutMs = 2000) {
  const target = new URL('/health', localBackendUrl(baseUrl))
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
    if (!response.ok) return { connected: false, state: 'unavailable' }
    const body = await response.json()
    return body?.status === 'ok'
      ? { connected: true, state: 'connected' }
      : { connected: false, state: 'invalid-response' }
  } catch (error) {
    return { connected: false, state: error?.name === 'TimeoutError' ? 'timeout' : 'unavailable' }
  }
}

/** The native Connection registry keeps DSH's browser authentication and trust checks. */
export function apply(ctx: Context, config: BridgeConfig = {}) {
  const projectId = config.timelineProjectId
  if (projectId !== undefined && (typeof projectId !== 'string' || !projectIdPattern.test(projectId))) {
    throw new Error('Invalid MemoryHub timeline project ID')
  }
  if (config.managedBackend !== undefined && typeof config.managedBackend !== 'boolean') {
    throw new Error('Invalid managed backend option')
  }
  if (config.managedBackend && config.backendUrl !== undefined) throw new Error('Choose a managed or explicit backend')
  const managed = config.managedBackend ? startManagedBackend() : undefined
  if (managed) ctx.effect(() => () => managed.stop())
  const external = managed ? undefined : localBackendUrl(config.backendUrl ?? 'http://127.0.0.1:8000')
  const withBackend = (handle: (backend: URL) => Response | Promise<Response>) => {
    const state = managed?.current()
    if (state) return 'url' in state ? handle(state.url) : reply({ connected: false, state: state.reason }, 503)
    return handle(external!)
  }
  const libraryManagement = config.sessionLibraries === true
  const withEventScope = (request: Request, handle: (backend: URL, id: string, library: boolean) => Promise<Response>) => {
    const selected = new URL(request.url).searchParams.get('library_id')
    if (selected !== null) {
      if (!libraryManagement || !projectIdPattern.test(selected)) return reply({ state: 'invalid-query' }, 400)
      return withBackend(backend => handle(backend, selected, true))
    }
    return projectId ? withBackend(backend => handle(backend, projectId, false)) : reply({ state: 'invalid-query' }, 400)
  }
  if (projectId !== undefined || libraryManagement) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: TIMELINE_PATH,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: request => request.method === 'HEAD'
        ? new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store',
          'X-MemoryHub-Library-Timeline': libraryManagement ? 'enabled' : 'disabled',
          ...(projectId ? { 'X-MemoryHub-Configured-Project': projectId } : {}),
        } })
        : withEventScope(request, (backend, id, library) => serveTimeline(request, backend, id, library)),
    }))
    for (const path of projectId ? EVENT_READ_PATHS : [EVENT_DETAIL_PATH, EVENT_SOURCE_PATH]) {
      ctx.effect(() => ctx.connection.fetch.register({
        path, methods: ['GET'], requestBody: 'buffered',
        fetch: request => withEventScope(request, (backend, id, library) =>
          serveEventRead(request, backend, id, id === projectId && config.usageAudit === true, library)),
      }))
    }
    for (const path of EVENT_WRITE_PATHS) {
      ctx.effect(() => ctx.connection.fetch.register({
        path, methods: ['POST'], requestBody: 'buffered',
        fetch: request => withEventScope(request, (backend, id, library) => serveEventWrite(request, backend, id, library)),
      }))
    }
  }
  if (config.sessionLibraries === true) {
    const desktop = config.managementOnly || config.desktopEvents
    if (!config.managementOnly) ctx.provide('memoryhubLibraryBackend', () => {
      const state = managed?.current()
      return external?.origin ?? (state && 'url' in state ? state.url.origin : undefined)
    })
    const routes = ctx.connection.fetch
    ctx.effect(() => routes.register({ path: KNOWLEDGE_PATH, methods: ['GET', 'DELETE'], requestBody: 'buffered',
      fetch: request => withBackend(backend => serveKnowledge(request, backend)) }))
    ctx.effect(() => routes.register({ path: KNOWLEDGE_UPLOAD_PATH, methods: ['POST'], requestBody: 'streaming',
      fetch: request => withBackend(backend => serveKnowledge(request, backend)) }))
    if (config.desktopEvents && !config.managementOnly) {
      ctx.inject(['llm', 'agentDefaultModel'], scope => {
        scope.effect(() => routes.register({ path: KNOWLEDGE_ANSWER_PATH, methods: ['POST'], requestBody: 'buffered',
          fetch: request => withBackend(backend =>
            serveKnowledgeAnswer(request, backend, scope, scope.agentDefaultModel.currentSelection())) }))
      })
    }
    for (const path of [ME_ITEMS, ME_SOURCE, ME_SUGGESTIONS]) {
      ctx.effect(() => routes.register({ path, methods: path === ME_SOURCE ? ['GET'] : ['GET', 'POST'], requestBody: 'buffered',
        fetch: request => withBackend(backend => serveMe(request, backend)) }))
    }
    ctx.effect(() => routes.register({ path: EVENT_ARCHIVE_PATH, methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: request => withEventScope(request, (backend, id, library) => library
        ? serveArchiveCorrection(request, backend, id) : Promise.resolve(reply({ state: 'invalid-query' }, 400))) }))
    ctx.effect(() => routes.register({ path: SESSION_LIBRARIES_PATH, methods: ['GET', 'HEAD'], requestBody: 'buffered',
      fetch: async request => request.method === 'HEAD' ? new Response(null, { status: 204, headers: {
        'Cache-Control': 'no-store',
      } })
        : withBackend(backend => serveSessionLibraries(request, backend)) }))
    ctx.effect(() => routes.register({ path: PROMPT_LIBRARIES_PATH, methods: ['GET'], requestBody: 'buffered',
      fetch: async request => withBackend(backend => serveSessionLibraries(request, backend, true)) }))
    const started = Date.now()
    ctx.inject(['sessions', 'sessionPersistence'], scope => {
      scope.effect(() => routes.register({ path: LIBRARY_OVERVIEW_PATH, methods: ['GET', 'POST'], requestBody: 'buffered',
        fetch: request => withBackend(backend => serveLibraryOverview(scope, request, backend)) }))
      const bind = (request: Request) => withBackend(backend =>
        serveSessionBinding(scope, request, backend, desktop))
      scope.effect(() => routes.register({ path: SESSION_BINDING_PATH, methods: ['GET', 'PUT'], requestBody: 'buffered',
        fetch: bind }))
      const pending = new Set<ReturnType<typeof setTimeout>>()
      scope.effect(() => () => { for (const timer of pending) clearTimeout(timer) })
      scope.on('session/created', session => {
        const { id, cwd, origin, parentSession, createdAt } = session.header
        if (!cwd || origin || parentSession || !(createdAt >= started) || !isLibrarySessionId(id)) return
        // The Web launcher supplies a bare UUID and commits a user's explicit
        // choice before opening the composer. Do not race its binding request.
        if (!desktop && !id.startsWith('session-')) return
        function enroll() {
          const state = managed?.current()
          if (state && 'reason' in state && state.reason === 'starting') {
            const timer = setTimeout(() => { pending.delete(timer); enroll() }, 400)
            pending.add(timer)
            return
          }
          void Promise.resolve(bind(new Request(`http://localhost${SESSION_BINDING_PATH}?session_id=${id}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"workspace_default":true}',
          }))).then(result => {
            if (!result.ok) console.warn('[asterism] workspace enrollment unavailable', result.status)
          }).catch(() => console.warn('[asterism] workspace enrollment unavailable'))
        }
        enroll()
      })
      if (config.managementOnly) return
      scope.effect(() => routes.register({ path: ME_ACCESS, methods: ['GET', 'PUT'], requestBody: 'buffered',
        fetch: request => withBackend(backend => serveMe(request, backend, scope)) }))
      scope.effect(() => routes.register({ path: PROMPT_LIBRARY_PATH, methods: ['PUT'], requestBody: 'buffered',
        fetch: async request => withBackend(backend => servePromptLibrary(scope, request, backend, desktop)) }))
    })
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: HEALTH_PATH,
    methods: managed ? ['GET', 'POST'] : ['GET'],
    requestBody: 'buffered',
    fetch: request => {
      if (request.method === 'POST' && request.headers.get('X-Asterism-Retry') === '1') managed?.retry()
      return withBackend(async backend => {
        const result = await checkBackendHealth(backend.href)
        return reply(result, result.connected ? 200 : 503)
      })
    },
  }))
  console.info('[memoryhub-service-bridge] loaded')
}
