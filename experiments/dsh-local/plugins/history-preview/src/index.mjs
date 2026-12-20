import { isAbsolute } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { projectUrl } from '../../turn-capture/src/index.ts'
import { canonicalWorkspace } from '../../turn-capture/src/collector.ts'
import { collectInput, backendReader } from './source.mjs'
import { PreviewScheduler } from './scheduler.mjs'
import { withCommittedCheckpoints } from './checkpoints.mjs'
import { executeHistoryExit } from './execute.mjs'
import { patchWriterProof } from '../../../native-patches/request-pause.mjs'

export const name = 'memoryhub-history-preview'
export const inject = ['agents', 'sessions', 'sessionQuery', 'workingDirectory']

/** Preview by default. Execution requires an explicit flag and the matching startup recovery gate. */
export function apply(ctx, config) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(config?.projectId)
    || !isAbsolute(config?.planFile ?? '')) throw new Error('Preview requires explicit project and absolute plan file')
  const settings = { ...config, backendUrl: config.backendUrl ?? 'http://127.0.0.1:8000' }
  if (config.execute !== undefined && typeof config.execute !== 'boolean') throw new Error('Invalid history execution flag')
  const execute = config.execute === true
  if (execute && patchWriterProof().targets.some(target => target.state !== 'patched')) {
    throw new Error('History execution requires the reviewed writer proof patch')
  }
  const project = projectUrl(settings.backendUrl, settings.projectId)
  const interval = config.intervalMs ?? 2000
  if (!Number.isSafeInteger(interval) || interval < 100) throw new Error('Invalid preview interval')
  const abort = new AbortController(), observed = new Map()
  let disposed = false, scanning
  const report = status => console.info('[memoryhub-history-preview]', JSON.stringify(status))
  const scheduler = new PreviewScheduler({ projectId: settings.projectId,
    getAgent: id => ctx.agents.get(SessionId(id)),
    collect: async (agent, notice, signal) => {
      const source = await collectInput(ctx, settings, agent, notice, signal)
      return execute ? withCommittedCheckpoints(source, { ...settings, sessionId: agent.id, signal }) : source
    },
    execute: execute ? (...args) => executeHistoryExit(ctx, settings, ...args) : undefined,
    timeoutMs: execute ? 12000 : undefined,
    publish: value => {
      ctx.emit('memoryhub/history-preview', value)
      report({ state: 'preview-ready', sessionId: value.sessionId, status: value.report.status,
        candidateEventId: value.report.candidate?.event_id ?? null, blockers: value.report.blockers.map(item => item.code) })
    }, report })
  ctx.on('memoryhub/turn-archived', notice => {
    if (notice.projectId !== settings.projectId) return
    if (notice.sealedEventId) scheduler.notify({ projectId: notice.projectId, sessionId: notice.sessionId, eventId: notice.sealedEventId })
    scheduler.refresh(notice.sessionId, notice.endSeq)
    void scheduler.tick()
  })
  // The backend close API has no push channel. Observe only live bound sessions; first observation is a baseline.
  async function scan() {
    if (disposed || scanning) return
    scanning = (async () => {
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]), get = backendReader(signal)
        const owner = await get(project)
        if (owner.id !== settings.projectId || owner.capture_enabled !== true) return
        const live = ctx.agents.list()
        for (const id of observed.keys()) if (!live.some(agent => agent.id === id)) observed.delete(id)
        for (const agent of live) {
          if (agent.session.header.origin === 'subagent' || typeof agent.session.header.cwd !== 'string'
            || canonicalWorkspace(agent.session.header.cwd) !== canonicalWorkspace(owner.root_path)) continue
          const state = await get(new URL(`${project}/streams/${encodeURIComponent(agent.id)}`))
          if (state.project_id !== settings.projectId || state.session_id !== agent.id) continue
          const previous = observed.get(agent.id)
          observed.set(agent.id, { agent, id: state.current_event?.id ?? null })
          if (previous?.agent === agent && previous.id && previous.id !== state.current_event?.id) {
            const event = await get(new URL(`${project}/events/${encodeURIComponent(previous.id)}`))
            if (event.project_id === settings.projectId && event.phase === 'sealed' && event.status === 'active') {
              scheduler.notify({ projectId: settings.projectId, sessionId: agent.id, eventId: previous.id })
            }
          }
        }
      } catch { if (!disposed) report({ state: 'discovery-unavailable' }) }
      if (!disposed) await scheduler.tick()
    })().finally(() => { scanning = null })
    await scanning
  }
  ctx.on('agent/status', () => { queueMicrotask(() => { if (!disposed) void scheduler.tick() }) })
  const timer = setInterval(() => { void scan() }, interval)
  timer.unref()
  ctx.effect(() => async () => {
    disposed = true; clearInterval(timer); abort.abort()
    await scheduler.stop(); await scanning
  })
  void scan()
  report({ state: 'loaded', projectId: settings.projectId, previewOnly: !execute })
}
