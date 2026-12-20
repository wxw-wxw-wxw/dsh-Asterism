import { mkdirSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '../../service-bridge/src/index.ts'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { analyzeTurn } from '../../turn-analysis/src/index.ts'
import { canonicalWorkspace, TurnCollector, type ProjectGate } from './collector.ts'
import { CaptureJournal, sourceIdentity, storageKey } from './journal.ts'
import { backendJson, BackendError, TurnProcessor } from './processor.ts'
import { projectUrl } from './index.ts'
import { isLibrarySessionId } from '../../prompt-library-id.mjs'

export const name = 'memoryhub-session-capture'
export const inject = ['sessions', 'sessionQuery', 'llm', 'memoryhubLibraryBackend']
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
function bindingUrl(backend: string, id: string) {
  return new URL('/session-library-bindings/' + id, projectUrl(backend, id))
}

type CaptureOptions = { stateDirectory?: string, intervalMs?: number, compactTools?: boolean }
export function apply(ctx: Context, config: CaptureOptions = {}) {
  startSessionCapture(ctx, config)
}

/** Enroll one native session per journal, even when two sessions share a library. */
export function startSessionCapture(ctx: Context, config: CaptureOptions = {}) {
  const root = config.stateDirectory ?? fileURLToPath(new URL('../../../.state/session-capture/', import.meta.url))
  const interval = config.intervalMs ?? 2000
  if (!isAbsolute(root) || !Number.isSafeInteger(interval) || interval < 100) throw new Error('Invalid session capture configuration')
  mkdirSync(root, { recursive: true })
  const known = new Set(readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory() && isLibrarySessionId(item.name))
    .map(item => item.name))
  const started = Date.now()
  const baselines = new Map<string, { header: SessionHeader, through: number, revision?: string, enrolling?: boolean, libraryId?: string }>()
  const workers = new Map<string, { journal: CaptureJournal, collector: TurnCollector, processor: TurnProcessor }>()
  const sealing = new Set<string>()
  let disposed = false, dirty = false, running: Promise<void> | undefined
  const report = (info: object) => console.info('[memoryhub-session-capture]', JSON.stringify(info))
  const backend = () => {
    const origin = ctx.memoryhubLibraryBackend()
    if (!origin) throw new Error('MemoryHub local service is not ready')
    return origin
  }

  async function gate(id: string): Promise<ProjectGate> {
    const value = await backendJson(bindingUrl(backend(), id))
    const library = value?.library
    if (value?.session_id !== id || typeof value.workspace_root !== 'string' || !uuid.test(library?.id ?? '')
      || !['project', 'custom'].includes(library.kind) || typeof library.capture_enabled !== 'boolean'
      || typeof library.updated_at !== 'string' || !library.updated_at) throw new Error('Invalid session capture binding')
    return { id: library.id, root_path: canonicalWorkspace(value.workspace_root),
      capture_enabled: library.capture_enabled, updated_at: library.updated_at }
  }

  function live(id: string) {
    const session = ctx.sessions.get(SessionId(id))
    return session && session.header.origin !== 'subagent' ? [{ header: session.header, seq: session.seq }] : []
  }

  function observe({ header, seq }: { header: SessionHeader, seq: number }) {
    if (!isLibrarySessionId(header.id) || header.origin === 'subagent') return
    known.add(header.id)
    // Capture the log boundary before awaiting a backend that may still be starting.
    if (!workers.has(header.id) && !baselines.has(header.id)) baselines.set(header.id, {
      header, through: seq - 1,
      enrolling: header.id.startsWith('session-') && header.createdAt >= started && !header.origin && !header.parentSession,
    })
  }

  async function scan() {
    for (const session of ctx.sessions.list()) observe(session)
    for (const id of known) {
      if (disposed) return
      if (sealing.has(id)) continue
      const observed = baselines.get(id)
      try {
        let worker = workers.get(id)
        // A desktop user can switch libraries before the first archive. Retire
        // the old worker here, serialized with ticks, without moving its journal.
        if (worker && observed?.libraryId && observed.libraryId !== worker.journal.state.projectId) {
          worker.collector.stop()
          worker.processor.stop()
          worker.journal.close()
          workers.delete(id)
          worker = undefined
        }
        if (!worker) {
          const owner = await gate(id)
          if (disposed || !owner.capture_enabled) continue
          if (baselines.get(id) !== observed) continue
          const journal = new CaptureJournal(join(root, id), owner.id)
          try {
            const collector = new TurnCollector(journal, () => gate(id), async sourceId => {
              if (sourceId !== id) throw new Error('Capture source scope changed')
              return ctx.sessionQuery.readSession(SessionId(sourceId))
            }, () => live(id), report, turn => turn.events.some(event => event.type === 'user/message'
              && event.data.source.kind === 'user'))
            const baseline = baselines.get(id)
            if (baseline && (baseline.revision === undefined || baseline.revision === owner.updated_at)
              && (baseline.libraryId === owner.id || !baseline.libraryId && !Object.keys(journal.state.streams).length)
              && canonicalWorkspace(baseline.header.cwd) === owner.root_path) {
              journal.bind(owner.root_path, owner.updated_at)
              journal.baseline(baseline.header, baseline.through)
            }
            const processor = new TurnProcessor(journal, bindingUrl(backend(), id), () => gate(id),
              (input, route, signal, compactText) => analyzeTurn(ctx, input, route, { signal, compactTools: config.compactTools, compactText }), report,
              (_project, source, suffix = '') => {
                if (source !== id) throw new Error('Archive source scope changed')
                return new URL(bindingUrl(backend(), id).href + '/archive' + suffix)
              }, { bound: true, routeIntents: true })
            workers.set(id, worker = { journal, collector, processor })
            baselines.delete(id)
          } catch (error) { journal.close(); throw error }
        }
        await worker.collector.tick()
        if (!disposed && !sealing.has(id)) await worker.processor.tick()
      } catch (error) {
        if (error instanceof BackendError && error.status === 404) {
          // A 404 can race the workspace binding PUT. Keep the original boundary
          // for fresh auto-enrolled sessions so a fast first turn is not lost.
          if (baselines.get(id) === observed && !observed?.enrolling && observed?.revision === undefined) baselines.delete(id)
        } else report({ state: 'unavailable', sessionId: id })
      }
    }
  }
  function requestScan() {
    if (disposed) return
    dirty = true
    if (running) return
    running = (async () => { while (dirty && !disposed) { dirty = false; await scan() } })()
      .catch(() => report({ state: 'unavailable' })).finally(() => { running = undefined })
  }
  ctx.on('session/created', session => { observe(session); requestScan() })
  ctx.on('session/event', (_session, event) => { if (event.type === 'turn/end') requestScan() })
  ctx.on('memoryhub/session-library-bound', (id, revision, libraryId) => {
    const session = live(id)[0]
    const previous = baselines.get(id)
    const worker = workers.get(id)
    if (session && (!worker || libraryId && libraryId !== worker.journal.state.projectId)) baselines.set(id, {
      header: session.header, through: previous?.enrolling ? previous.through : session.seq - 1, revision,
      enrolling: previous?.enrolling, libraryId,
    })
    requestScan()
  })
  const timer = setInterval(requestScan, interval)
  timer.unref()
  ctx.effect(() => async () => {
    disposed = true
    clearInterval(timer)
    for (const { collector, processor } of workers.values()) { collector.stop(); processor.stop() }
    await running
    for (const { journal } of workers.values()) journal.close()
  })
  requestScan()
  report({ state: 'loaded' })
  // No second journal owner. POST only schedules work on the existing scan loop.
  function control(id: string, libraryId: string, retryId?: string) {
    const worker = workers.get(id)
    if (disposed || !worker || worker.journal.state.projectId !== libraryId) return null
    const recovery = worker.processor.recovery
    if (retryId !== undefined) {
      if (!recovery.request(id, retryId)) return null
      requestScan()
    }
    return recovery.status(id)
  }

  // Reserve just this session while checking its native tail and committing the close.
  // A completed turn may still be waiting for the collector to create its journal file.
  control.seal = async (id: string, libraryId: string, lastEnd: number, commit: () => Promise<Response>) => {
    const worker = workers.get(id)
    const status = control(id, libraryId)
    if (!worker || !status || !['waiting', 'archived', 'deleted'].includes(status.phase) || sealing.has(id)) return null
    sealing.add(id)
    try {
      const snapshot = await ctx.sessionQuery.readSession(SessionId(id))
      const cursor = worker.journal.state.streams[storageKey(id)]
      if (disposed || workers.get(id) !== worker || !cursor || cursor.needsBaseline
        || sourceIdentity(cursor.header) !== sourceIdentity(snapshot.session)
        || !Number.isSafeInteger(lastEnd) || lastEnd < 0 || cursor.throughSeq < lastEnd
        || snapshot.events.length <= cursor.throughSeq || worker.journal.pending().length
        || live(id).some(row => row.seq !== snapshot.events.length)) return null
      for (let index = cursor.throughSeq + 1; index < snapshot.events.length; index++) {
        const type = snapshot.events[index].type
        if (type === 'turn/start' || type === 'turn/end') return null
      }
      return await commit()
    } finally {
      sealing.delete(id)
      requestScan()
    }
  }
  control.historyReady = (id: string, end: number) => {
    const worker = workers.get(id)
    if (disposed || sealing.has(id)) return false
    if (!worker) return !known.has(id) || !readdirSync(root).includes(id)
    const cursor = worker.journal.state.streams[storageKey(id)]
    return !!cursor && !cursor.needsBaseline && cursor.throughSeq >= end && !worker.journal.pending().length
  }

  // Reserve every binding before the first await. Establish the replacement baseline
  // at the checked native boundary so a new turn during the SQLite commit is collected.
  control.handoff = async (ids: string[], from: string, to: string | null, commit: () => Promise<any>) => {
    if (disposed || ids.some(id => sealing.has(id))) return null
    for (const id of ids) sealing.add(id)
    try {
      await running
      const boundaries = new Map<string, { header: SessionHeader, through: number }>()
      for (const id of ids) {
        const worker = workers.get(id)
        const status = control(id, from)
        if (!worker || !status || !['waiting', 'archived', 'deleted'].includes(status.phase)
          || worker.journal.pending().length || !to) return null
        const snapshot = await ctx.sessionQuery.readSession(SessionId(id))
        const cursor = worker.journal.state.streams[storageKey(id)]
        if (!cursor || cursor.needsBaseline || sourceIdentity(cursor.header) !== sourceIdentity(snapshot.session)
          || snapshot.events.length <= cursor.throughSeq
          || snapshot.events.slice(cursor.throughSeq + 1).some(e => e.type === 'turn/start' || e.type === 'turn/end')
          || snapshot.events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')?.type === 'turn/start') return null
        boundaries.set(id, { header: cursor.header, through: snapshot.events.length - 1 })
      }
      if (disposed || [...boundaries].some(([id, b]) => live(id).some(s => s.seq !== b.through + 1))) return null
      let result
      try { result = await commit() } catch (error) {
        // A lost response can follow a successful transaction. Verify bindings
        // before switching journals, without ever replaying a destructive command.
        if (!to || !ids.length) throw error
        const owners = await Promise.all(ids.map(gate))
        if (owners.some(owner => owner.id !== to)) throw error
        try {
          await backendJson(new URL('/libraries/' + from, backend()))
          throw error
        } catch (check) {
          if (!(check instanceof BackendError && check.status === 404)) throw error
        }
        result = { deleted: from, replacement_id: to }
      }
      if (result.deleted !== from || result.replacement_id !== to) throw new Error('Unconfirmed library transfer')
      for (const [id, boundary] of boundaries) baselines.set(id, { ...boundary, libraryId: to! })
      return result
    } finally {
      for (const id of ids) sealing.delete(id)
      requestScan()
    }
  }
  return control
}
