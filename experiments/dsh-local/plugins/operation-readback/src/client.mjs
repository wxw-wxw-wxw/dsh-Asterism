import { projectUrl } from '../../turn-capture/src/index.ts'
import { backendReader } from '../../history-preview/src/source.mjs'

export const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const pauseReason = 'replacement_unresolved'
export const inSession = (value, { projectId, sessionId }) =>
  value?.project_id === projectId && value?.session_id === sessionId

export function operationClient(options) {
  const { backendUrl, projectId, sessionId, signal } = options
  const target = projectUrl(backendUrl, projectId)
  const operations = new URL(`${target.pathname}/operations`, target)
  const url = path => new URL(operations.pathname + path, operations)
  const route = (id, suffix = '') => {
    if (!operationIdPattern.test(id)) throw new Error('Invalid operation id')
    return url('/' + id + suffix)
  }
  const get = backendReader(signal, 1100000)
  async function write(url, method, status, body) {
    signal.throwIfAborted()
    const response = await fetch(url, { method, signal, redirect: 'error', cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    // All writes are confirmed by an independent read of the resulting state.
    await response.body?.cancel()
    if (response.status !== status) throw new Error('Operation write did not confirm')
  }
  return {
    async gate() {
      const target = url('/request-gate')
      target.searchParams.set('session_id', sessionId)
      const value = await get(target), pause = value?.pause
      if (!inSession(value, options) || (pause !== null
        && (!inSession(pause, options) || !operationIdPattern.test(pause.operation_id) || pause.reason_code !== pauseReason))) {
        throw new Error('Invalid operation gate')
      }
      return pause
    },
    audit: id => get(route(id)),
    evidence: id => backendReader(signal, 1100000)(route(id, '/evidence')),
    intent: id => get(route(id, '/application-intent')),
    resolution: id => get(route(id, '/resolution')),
    prepare: body => write(operations, 'POST', 201, body),
    pause: id => write(route(id, '/request-pause'), 'PUT', 200),
    applying: (id, body) => write(route(id, '/application-intent'), 'PUT', 200, body),
    commit: (id, body) => write(route(id, '/commit'), 'PUT', 200, body),
    abort: (id, body) => write(route(id, '/abort'), 'PUT', 200, body),
    reserveRecovery: id => write(route(id, '/recovery-attempt'), 'POST', 204),
  }
}
