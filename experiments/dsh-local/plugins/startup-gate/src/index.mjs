import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { patchRuntime, patchWriterProof } from '../../../native-patches/request-pause.mjs'
import { projectUrl } from '../../turn-capture/src/index.ts'
import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { recoverPausedOperation } from '../../operation-readback/src/reconcile.mjs'

export const name = 'memoryhub-startup-gate'
export const inject = ['agents', 'sessions', 'workingDirectory']

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const reason = 'replacement_unresolved'
const maxBytes = 8192

function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Invalid startup scope directory')
  return canonicalWorkspace(path)
}

function hasKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

async function readJson(url, signal) {
  signal.throwIfAborted()
  const response = await fetch(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal })
  if (response.status !== 200 || !response.body
    || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel().catch(() => {})
    throw new Error('Unavailable startup data')
  }
  const reader = response.body.getReader(), chunks = []
  let bytes = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('Oversized startup data')
      chunks.push(value)
    }
    signal.throwIfAborted()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function checkedPause(value, projectId, sessionId) {
  const sameScope = item => item.project_id === projectId && item.session_id === sessionId
  if (!hasKeys(value, ['project_id', 'session_id', 'pause']) || !sameScope(value)) throw new Error('Invalid startup gate')
  const pause = value.pause
  if (pause === null) return null
  if (!hasKeys(pause, ['project_id', 'session_id', 'operation_id', 'reason_code', 'created_at']) || !sameScope(pause)
    || typeof pause.operation_id !== 'string' || !uuid.test(pause.operation_id) || pause.reason_code !== reason
    || typeof pause.created_at !== 'string' || !Number.isFinite(Date.parse(pause.created_at))) {
    throw new Error('Invalid persistent pause')
  }
  return pause
}

/** The native factory awaits this listener inside maintenance, before its driver can claim input. */
export async function apply(ctx, config) {
  const projectId = config?.projectId
  if (typeof projectId !== 'string' || !uuid.test(projectId)) throw new Error('Startup gate requires an explicit project ID')
  const root = directory(config.rootPath)
  if (!statSync(root).isDirectory()) throw new Error('Startup gate requires a project directory')
  const backendUrl = config.backendUrl ?? 'http://127.0.0.1:8000'
  const project = projectUrl(backendUrl, projectId)
  if (config.recover !== undefined && typeof config.recover !== 'boolean') throw new Error('Invalid startup recovery flag')
  const recover = config.recover === true
  const timeoutMs = config.timeoutMs ?? 2000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000) throw new Error('Invalid startup gate timeout')
  if (patchRuntime().targets.some(target => target.state !== 'patched')) throw new Error('Startup gate requires the reviewed native pause patch')
  if (recover && patchWriterProof().targets.some(target => target.state !== 'patched')) {
    throw new Error('Startup recovery requires the reviewed native writer proof patch')
  }
  if (ctx.agents.list().length) throw new Error('Startup gate must be installed before any agents are registered')

  const stopped = new AbortController()
  ctx.effect(() => () => stopped.abort())
  const bindingCheck = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)])
  try {
    // Validate the explicit root before any AgentLoop that depends on this gate can start.
    const owner = await readJson(project, bindingCheck)
    if (owner?.id !== projectId || directory(owner.root_path) !== root) throw new Error('Wrong startup project')
    bindingCheck.throwIfAborted()
  } catch {
    throw new Error('MemoryHub startup gate could not verify the configured project and directory.')
  }
  if (ctx.agents.list().length) throw new Error('Startup gate must be installed before any agents are registered')
  const scope = agent => {
    const original = directory(agent.session.header.cwd)
    const current = directory(ctx.workingDirectory.get(agent.session))
    if (original !== root && current !== root) return false
    if (original !== root || current !== root) throw new Error('Conflicting startup scope')
    return true
  }
  ctx.on('agent/created', async ({ agent, signal }) => {
    if (agent.session.header.origin === 'subagent') return
    try {
      if (!scope(agent)) return
      const sessionId = agent.id
      if (typeof sessionId !== 'string' || !sessionId.length || sessionId.length > 255
        || agent.session.header.id !== sessionId || typeof agent.pauseRequests !== 'function') throw new Error('Invalid startup agent')
      const control = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
      // A recording toggle does not withdraw an existing pause obligation.
      const url = new URL(`${project.pathname}/operations/request-gate`, project)
      url.searchParams.set('session_id', sessionId)
      const pause = checkedPause(await readJson(url, control), projectId, sessionId)
      control.throwIfAborted()
      if (ctx.agents.get(sessionId) !== agent || !scope(agent)) throw new Error('Startup agent changed')
      if (pause !== null) {
        const hold = agent.pauseRequests(reason)
        if (!agent.requestsPaused) throw new Error('Native startup pause was not acquired')
        const recoverySignal = AbortSignal.any([stopped.signal, AbortSignal.timeout(10000), ...(signal ? [signal] : [])])
        const issue = recover ? await recoverPausedOperation(ctx, agent, { projectId, backendUrl, sessionId,
          rootPath: root, operationId: pause.operation_id, signal: recoverySignal }) : 'read_only_gate'
        const resolved = issue === null
        if (resolved) hold.release()
        console.info('[memoryhub-startup-gate]', JSON.stringify({ state: resolved ? 'reconciled' : 'paused',
          projectId, sessionId, operationId: pause.operation_id, ...(issue ? { reason: issue } : {}) }))
      }
    } catch {
      // The factory aborts publication with keepInbox when this awaited check fails.
      throw new Error('MemoryHub startup gate could not verify this session. Check the local service and reopen the session.')
    }
  })
  // The launcher makes AgentLoop depend on this service. Publish only after registering the listener.
  ctx.provide('memoryhubStartupGate', true)
  if (recover) ctx.provide('memoryhubHistoryRecovery', Object.freeze({ projectId, backendUrl }))
  console.info('[memoryhub-startup-gate]', JSON.stringify({ state: 'loaded', projectId }))
}
