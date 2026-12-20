import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AnalysisInputTooLong, analyzeTurn } from '../../turn-analysis/src/index.ts'
import { ArchiveRecovery, analysisIssue, type ArchiveIssue } from './recovery.ts'
import type { AnalysisInput } from '../../turn-analysis/src/index.ts'
import type { AnalysisResult } from '../../turn-analysis/src/index.ts'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { atomicJson, CaptureJournal } from './journal.ts'
import type { CapturedTurn } from './journal.ts'
import { canonicalWorkspace } from './collector.ts'
import type { ProjectGate } from './collector.ts'

export class BackendError extends Error {
  status: number
  constructor(status: number) { super('Event backend request failed'); this.status = status }
}

export async function backendJson(url: URL, body?: unknown) {
  const response = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) { await response.body?.cancel(); throw new BackendError(response.status) }
  return response.json()
}

export function streamUrl(project: URL, sessionId: string, suffix = ''): URL {
  return new URL(`${project.href}/streams/${encodeURIComponent(sessionId)}${suffix}`)
}

export function jobPath(journal: CaptureJournal, turn: CapturedTurn): string {
  return join(dirname(journal.turnPath(turn)), `analysis-${turn.endSeq}.json`)
}

/** Acknowledged transient copies are removed; SQLite remains the independent original. */
export function acknowledge(journal: CaptureJournal, turn: CapturedTurn): void {
  for (const path of [jobPath(journal, turn), journal.turnPath(turn)]) {
    if (existsSync(path)) unlinkSync(path)
  }
}

type StreamTarget = (project: URL, sessionId: string, suffix?: string) => URL
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export async function receiptFor(project: URL, turn: CapturedTurn, target: StreamTarget = streamUrl, bound = false) {
  try {
    const receipt = await backendJson(target(project, turn.sourceHeader.id, `/turns/${turn.endSeq}`))
    if ((bound ? typeof receipt.project_id !== 'string' || !UUID.test(receipt.project_id) : receipt.project_id !== turn.projectId)
      || receipt.session_id !== turn.sourceHeader.id
      || receipt.start_seq !== turn.startSeq || receipt.end_seq !== turn.endSeq
      || !['accepted', 'deleted'].includes(receipt.status)) throw new Error('Invalid turn receipt')
    return receipt
  } catch (error) {
    if (error instanceof BackendError && error.status === 404) return null
    throw error
  }
}

/** Serial consumer; a failed/ambiguous model call requires an explicit retry, not a poll. */
export class TurnProcessor {
  private disposed = false
  private abort = new AbortController()
  readonly journal: CaptureJournal
  readonly project: URL
  readonly readProject: () => Promise<ProjectGate>
  readonly recovery = new ArchiveRecovery()
  readonly analyze: (input: AnalysisInput, route: ModelSelection, signal: AbortSignal, compactText: boolean) => Promise<{ result: AnalysisResult }>
  readonly report: (status: object) => void
  readonly target: StreamTarget
  readonly bound: boolean
  readonly routeIntents: boolean

  constructor(journal: CaptureJournal, project: URL, readProject: () => Promise<ProjectGate>,
    analyze: TurnProcessor['analyze'], report: (status: object) => void, target: StreamTarget = streamUrl,
    options: { bound?: boolean, routeIntents?: boolean } = {}) {
    this.journal = journal
    this.project = project
    this.readProject = readProject
    this.analyze = analyze
    this.report = report
    this.target = target
    this.bound = options.bound === true
    this.routeIntents = this.bound && options.routeIntents === true
  }

  static withModel(ctx: Pick<Context, 'llm'>, journal: CaptureJournal, project: URL,
    readProject: () => Promise<ProjectGate>, report: (status: object) => void) {
    return new TurnProcessor(journal, project, readProject,
      (input, route, signal, compactText) => analyzeTurn(ctx, input, route, { signal, compactText }), report)
  }

  async tick(): Promise<void> {
    const blocked = new Set<string>()
    const turns = this.journal.pending(sessionId => {
      this.recovery.corrupt(sessionId)
      this.report({ state: 'source-corrupt', sessionId })
    })
    this.recovery.begin(turns)
    for (const turn of turns) {
      const id = turn.sourceHeader.id
      if (this.disposed) return
      if (blocked.has(id)) continue
      let issue: ArchiveIssue = 'unavailable'
      try {
        const receipt = await receiptFor(this.project, turn, this.target, this.bound).catch(error => {
          // A foreign receipt (e.g. after a library move) must never authorize another analysis.
          if (error instanceof BackendError && error.status === 409) issue = 'receipt-conflict'
          throw error
        })
        if (this.disposed) return
        if (receipt) {
          acknowledge(this.journal, turn)
          this.recovery.set(turn, receipt.status === 'deleted' ? 'deleted' : 'archived')
          this.report({ state: receipt.status === 'deleted' ? 'deleted-cleaned' : 'acknowledged', projectId: receipt.project_id, sessionId: id, endSeq: turn.endSeq,
            ...(receipt.status === 'accepted' && typeof receipt.sealed_event_id === 'string'
              ? { sealedEventId: receipt.sealed_event_id } : {}) })
          continue
        }
        const gate = await this.readProject()
        if (this.disposed) return
        issue = 'scope'
        if (gate.id !== turn.projectId || !gate.capture_enabled) throw new Error('Capture disabled or moved')
        if (canonicalWorkspace(gate.root_path) !== canonicalWorkspace(turn.sourceHeader.cwd)) throw new Error('Scope differs')
        const path = jobPath(this.journal, turn)
        issue = 'corrupt'
        const hasJob = existsSync(path)
        let job = hasJob ? JSON.parse(readFileSync(path, 'utf8')) : null
        if (hasJob && !job) throw new Error('Empty analysis marker')
        let compactText = false
        if (job && (job.version !== 1 || job.state !== 'ready')) {
          const reason = analysisIssue(job)
          if (!this.recovery.approved(turn, reason)) {
            this.recovery.set(turn, 'paused', reason, job.compact === true)
            blocked.add(id)
            this.report({ state: 'analysis-needs-review', sessionId: id, endSeq: turn.endSeq })
            continue
          }
          // The durable pause remains until a fresh plan and gate have been checked.
          compactText = reason === 'oversize' || job.compact === true
          job = null
        }
        if (!job) {
          issue = 'unavailable'
          const humans = turn.events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
          const source = humans.length === 1 && humans[0].type === 'user/message' ? humans[0].data.source : undefined
          const rpc = source && 'rpcId' in source ? source.rpcId : undefined
          const requestId = typeof rpc === 'string' && UUID.test(rpc) ? rpc : null
          const state = this.routeIntents ? await backendJson(this.target(this.project, id, '/plan'), { request_id: requestId })
            : await backendJson(this.target(this.project, id))
          if (this.disposed) return
          if ((this.routeIntents ? !UUID.test(state.project_id) : state.project_id !== turn.projectId)
            || state.session_id !== id) throw new Error('Stream scope differs')
          if (!turn.modelSelection) { issue = 'no-model'; throw new Error('Pending source has no recorded model') }
          const current = state.current_event
          const input: AnalysisInput = { projectId: turn.projectId, sessionId: id, turn,
            current: current ? { projectId: turn.projectId, sessionId: id, title: current.title,
              event_type: current.event_type, summary: JSON.parse(current.working_summary) } : null }
          const latest = await this.readProject()
          if (this.disposed) return
          if (!latest.capture_enabled || latest.id !== gate.id || latest.updated_at !== gate.updated_at
            || latest.root_path !== gate.root_path) { issue = 'scope'; throw new Error('Changed capture gate') }
          // Publish before dispatch: a crash cannot silently cause a second paid request.
          atomicJson(path, { version: 1, state: 'running', compact: compactText })
          this.recovery.set(turn, 'analyzing', undefined, compactText)
          let analyzed
          try {
            analyzed = await this.analyze(input, turn.modelSelection, this.abort.signal, compactText)
          } catch (error) {
            if (this.disposed) return
            const reason = error instanceof AnalysisInputTooLong ? (compactText ? 'too-large' : 'oversize') : 'analysis'
            atomicJson(path, { version: 1, state: 'failed', reason, compact: compactText })
            this.recovery.set(turn, 'paused', reason, compactText)
            blocked.add(id)
            this.report({ state: 'processing-paused', sessionId: id, endSeq: turn.endSeq })
            continue
          }
          if (this.disposed) return
          job = { version: 1, state: 'ready', compact: compactText, payload: {
            source_header: turn.sourceHeader, events: turn.events, project_revision: gate.updated_at,
            expected_previous_end_seq: state.last_end_seq,
            expected_current_event_id: current?.id ?? null, expected_event_updated_at: current?.updated_at ?? null,
            ...(this.routeIntents ? { expected_archive_library_id: state.project_id } : {}),
            analysis: analyzed.result,
          } }
          atomicJson(path, job)
        }
        if (this.disposed) return
        if (!job.payload) throw new Error('Invalid cached analysis')
        this.recovery.set(turn, 'writing', undefined, job.compact === true)
        issue = 'uncertain'
        let accepted
        try {
          accepted = await backendJson(this.target(this.project, id, '/turns'), job.payload)
          if (accepted.project_id !== (job.payload.expected_archive_library_id ?? turn.projectId) || accepted.session_id !== id
            || accepted.start_seq !== turn.startSeq || accepted.end_seq !== turn.endSeq
            || accepted.status !== 'accepted') throw new Error('Invalid applied receipt')
        } catch (error) {
          if (error instanceof BackendError && error.status === 410) {
            acknowledge(this.journal, turn)
            this.recovery.set(turn, 'deleted')
            continue
          }
          if (error instanceof BackendError) issue = 'write'
          if (error instanceof BackendError && [409, 422].includes(error.status)) {
            // A rejected proposal may derive from an event the user just deleted.
            // Retain only the pause marker, not its stale summary or request body.
            issue = error.status === 409 ? 'conflict' : 'rejected'
            atomicJson(path, { version: 1, state: 'blocked', reason: issue, compact: job.compact === true })
          }
          throw error
        }
        if (this.disposed) return
        acknowledge(this.journal, turn)
        this.recovery.set(turn, 'archived', undefined, job.compact === true)
        this.report({ state: 'archived', projectId: accepted.project_id, sessionId: id, endSeq: turn.endSeq,
          ...(typeof accepted.sealed_event_id === 'string'
            ? { sealedEventId: accepted.sealed_event_id } : {}) })
      } catch {
        this.recovery.set(turn, 'paused', issue)
        blocked.add(id)
        this.report({ state: 'processing-paused', sessionId: id, endSeq: turn.endSeq })
      }
    }
  }

  stop(): void { this.disposed = true; this.abort.abort() }
}
