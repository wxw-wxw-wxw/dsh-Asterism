import { preflightHistoryExit } from '../../../evals/history-exit.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Process-local scheduling. Each maintenance window handles at most one fragment. */
export class PreviewScheduler {
  constructor({ projectId, getAgent, collect, publish, execute, report = () => {}, timeoutMs = 5000 }) {
    Object.assign(this, { projectId, getAgent, collect, publish, execute, report, timeoutMs })
    this.entries = new Map()
    this.abort = new AbortController()
    this.disposed = false
  }
  notify(notice) {
    if (this.disposed || notice?.projectId !== this.projectId || !uuid.test(notice.eventId)
      || typeof notice.sessionId !== 'string' || !notice.sessionId || notice.sessionId.length > 255) return
    const previous = this.entries.get(notice.sessionId)
    if (previous?.notice.eventId === notice.eventId) return
    if (!previous && this.entries.size >= 64) { this.report({ state: 'preview-session-limit' }); return }
    this.entries.set(notice.sessionId, { notice: structuredClone(notice), revision: 0,
      attempted: null, done: false, task: previous?.task })
  }
  refresh(sessionId, endSeq) {
    const entry = this.entries.get(sessionId)
    if (entry && Number.isSafeInteger(endSeq) && (entry.endSeq ?? -1) < endSeq) {
      entry.endSeq = endSeq; entry.revision++
    }
  }
  async tick() {
    if (this.disposed) return
    const tasks = []
    for (const [id, entry] of this.entries) {
      const agent = this.getAgent(id)
      if (!agent && !entry.task) { this.entries.delete(id); continue }
      if (entry.task || entry.done || !agent) continue
      const key = agent.session.seq + ':' + entry.revision
      const revision = entry.revision
      if (entry.attempted === key || agent.status !== 'idle') continue
      let task
      try {
        task = agent.runMaintenance(async nativeSignal => {
          entry.attempted = key
          const signal = AbortSignal.any([nativeSignal, this.abort.signal, AbortSignal.timeout(this.timeoutMs)])
          const current = () => !this.disposed && !signal.aborted && this.getAgent(id) === agent
            && this.entries.get(id) === entry && entry.revision === revision
          if (!current()) return
          const source = await this.collect(agent, entry.notice, signal)
          if (!current()) return
          const result = preflightHistoryExit(source.input, source.preflightOptions)
          await source.validate()
          if (!current()) return
          entry.done = true
          this.publish({ projectId: this.projectId, sessionId: id, report: result })
          if (this.execute && result.status === 'candidate_preview' && current()) {
            const outcome = await this.execute(agent, source, result, signal, current)
            this.report({ ...outcome, sessionId: id })
            // Progress is re-planned from the new log, with its committed receipt.
            // Abort and uncertainty wait for a later archival trigger or explicit recovery.
            entry.done = outcome.state !== 'committed'
          }
        })
      } catch { continue } // Another maintenance owner can coexist with public idle; do not consume the attempt.
      entry.task = Promise.resolve(task).catch(error => {
        if (!this.disposed) this.report({ state: 'preview-paused', sessionId: id,
          code: error?.previewCode ?? 'unavailable_or_cancelled' })
      }).finally(() => {
        entry.task = null
        const latest = this.entries.get(id)
        if (latest && latest !== entry) latest.task = null
      })
      tasks.push(entry.task)
    }
    await Promise.all(tasks)
  }
  async stop() {
    this.disposed = true
    this.abort.abort()
    await Promise.allSettled([...this.entries.values()].map(entry => entry.task).filter(Boolean))
    this.entries.clear()
  }
}
