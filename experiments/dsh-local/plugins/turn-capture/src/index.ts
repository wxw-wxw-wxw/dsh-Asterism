import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { TurnCollector } from './collector.ts'
import type { ProjectGate } from './collector.ts'
import { CaptureJournal } from './journal.ts'
import { TurnProcessor } from './processor.ts'

export interface ArchivedTurnNotice { projectId: string, sessionId: string, endSeq: number, sealedEventId?: string }
declare module '@deepseek-ai/cordis' {
  interface Events { 'memoryhub/turn-archived'(notice: ArchivedTurnNotice): void }
}

export const name = 'memoryhub-turn-capture'
export const inject = ['sessions', 'sessionQuery']

export interface CaptureConfig {
  projectId: string
  stateDirectory?: string
  backendUrl?: string
  intervalMs?: number
  analyze?: boolean
}

export function projectUrl(base: string, projectId: string): URL {
  const origin = new URL(base)
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
    || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Capture backend must be a local HTTP origin')
  }
  return new URL(`/projects/${encodeURIComponent(projectId)}`, origin)
}

export async function readProjectGate(target: URL): Promise<ProjectGate> {
  const response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(2000) })
  if (!response.ok) throw new Error('Project gate is unavailable')
  const value = await response.json()
  if (!value || typeof value.id !== 'string' || typeof value.root_path !== 'string'
    || typeof value.capture_enabled !== 'boolean' || typeof value.updated_at !== 'string'
    || !value.updated_at) throw new Error('Invalid project gate')
  return value
}

/** Explicit opt-in only. Pending raw copies do not become confirmed project knowledge. */
export function apply(ctx: Context, config: CaptureConfig) {
  if (typeof config?.projectId !== 'string' || !config.projectId.trim()) throw new Error('Capture requires a project ID')
  if (config.analyze !== undefined && typeof config.analyze !== 'boolean') throw new Error('Analyze must be an explicit boolean')
  const target = projectUrl(config.backendUrl ?? 'http://127.0.0.1:8000', config.projectId)
  const directory = config.stateDirectory ?? fileURLToPath(new URL('../../../.state/capture/', import.meta.url))
  if (!isAbsolute(directory)) throw new Error('Capture state directory must be absolute')
  const intervalMs = config.intervalMs ?? 2000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new Error('Invalid capture polling interval')
  const journal = new CaptureJournal(directory, config.projectId)
  const collector = new TurnCollector(journal,
    () => readProjectGate(target),
    id => ctx.sessionQuery.readSession(SessionId(id)),
    () => ctx.sessions.list().map(session => ({ header: session.header, seq: session.seq })),
    status => console.info('[memoryhub-turn-capture]', JSON.stringify(status)),
  )
  let disposed = false
  let dirty = false
  let running: Promise<void> | undefined
  let processor: TurnProcessor | undefined

  function requestScan() {
    if (disposed) return
    dirty = true
    if (running) return
    running = (async () => {
      while (dirty && !disposed) {
        dirty = false
        try {
          await collector.tick()
          if (!disposed) await processor?.tick()
        } catch {
          console.info('[memoryhub-turn-capture]', JSON.stringify({ state: 'unavailable' }))
        }
      }
    })().finally(() => { running = undefined })
  }

  ctx.on('session/created', session => {
    collector.observe(session.header, session.seq)
    requestScan()
  })
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'turn/end') requestScan()
  })
  if (config.analyze) {
    ctx.inject(['llm'], analysisCtx => {
      const consumer = TurnProcessor.withModel(analysisCtx, journal, target, () => readProjectGate(target),
        status => {
          console.info('[memoryhub-event-processor]', JSON.stringify(status))
          const notice = status as { state?: string, projectId?: string, sessionId?: string, endSeq?: number, sealedEventId?: string }
          if (['archived', 'acknowledged'].includes(notice.state ?? '') && notice.projectId === config.projectId
            && typeof notice.sessionId === 'string' && Number.isSafeInteger(notice.endSeq)) {
            ctx.emit('memoryhub/turn-archived', { projectId: config.projectId,
              sessionId: notice.sessionId, endSeq: notice.endSeq!,
              ...(typeof notice.sealedEventId === 'string' ? { sealedEventId: notice.sealedEventId } : {}) })
          }
        })
      processor = consumer
      console.info('[memoryhub-event-processor] loaded')
      analysisCtx.effect(() => () => { consumer.stop(); if (processor === consumer) processor = undefined })
      requestScan()
    })
  }
  const timer = setInterval(requestScan, intervalMs)
  timer.unref()
  ctx.effect(() => async () => {
    disposed = true
    clearInterval(timer)
    collector.stop()
    processor?.stop()
    await running
    journal.close()
  })
  requestScan()
  console.info('[memoryhub-turn-capture] loaded', JSON.stringify({ projectId: config.projectId }))
}
