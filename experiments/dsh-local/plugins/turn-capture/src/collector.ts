import { realpathSync } from 'node:fs'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import { CaptureJournal, sourceIdentity, storageKey } from './journal.ts'
import type { CapturedTurn } from './journal.ts'
import { resolveSessionModel } from '../../turn-analysis/src/index.ts'
import { isMeSuggestionRequest } from '../../me-suggestion-request.mjs'
import { isKnowledgePromptId } from '../../prompt-library-id.mjs'

export interface ProjectGate {
  id: string
  root_path: string
  capture_enabled: boolean
  updated_at: string
}

interface Candidate {
  header: SessionHeader
  /** Null means this source was not observed after capture became ready. */
  baseline: number | null
}

export function canonicalWorkspace(path: string): string {
  const value = realpathSync.native(path)
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** Pair complete turns, never an unfinished or baseline-straddling tail. */
export function closedTurns(snapshot: SessionLogSnapshot, throughSeq: number, projectId: string,
  onlyEnd?: number): CapturedTurn[] {
  const result: CapturedTurn[] = []
  let start = -1
  for (let index = Math.max(throughSeq + 1, snapshot.inheritedEventCount); index < snapshot.events.length; index++) {
    const event = snapshot.events[index]
    if (event.seq !== index) throw new Error('Source log is not contiguous')
    if (event.type === 'turn/start') {
      if (start !== -1) throw new Error('Source has an unbalanced nested turn')
      start = index
    } else if (event.type === 'turn/end' && start !== -1) {
      const opening = snapshot.events[start]
      if (opening.type !== 'turn/start' || opening.data.turn !== event.data.turn) {
        throw new Error('Source turn boundaries disagree')
      }
      // A confirmed history step only needs the chosen turn's model projection.
      if (onlyEnd !== undefined && event.seq !== onlyEnd) { start = -1; continue }
      let modelSelection
      try { modelSelection = resolveSessionModel(snapshot, event.seq) } catch {
        // A turn aborted before route selection can still be retained for audit.
      }
      result.push({
        version: 1, projectId, sourceHeader: snapshot.session,
        turn: opening.data.turn, startSeq: opening.seq, endSeq: event.seq,
        endReason: event.data.reason.kind, events: snapshot.events.slice(start, index + 1),
        ...(modelSelection ? { modelSelection } : {}),
      })
      start = -1
    }
  }
  return result
}

/** Manual history and automatic capture must exclude the same private tool turns. */
export function privateTurnReason(turn: CapturedTurn) {
  if (turn.events.some(event => event.type === 'tool/call' && event.data.name === 'knowledge_search'
    || event.type === 'user/message' && event.data.source.kind === 'user'
      && 'rpcId' in event.data.source && isKnowledgePromptId(event.data.source.rpcId))) return 'skipped-knowledge-recall'
  if (turn.events.some(event => event.type === 'tool/call' && event.data.name === 'memory_me_search'))
    return 'skipped-personal-recall'
  if (turn.events.some(event => event.type === 'tool/call' && event.data.name === 'memory_me_suggest'
    || event.type === 'user/message' && event.data.source.kind === 'user' && isMeSuggestionRequest(event.data.content)))
    return 'skipped-personal-suggestion'
}

/** Serial, per-session capture. It never creates a semantic Event or calls a model. */
export class TurnCollector {
  private candidates = new Map<string, Candidate>()
  private ready = false
  private disposed = false
  readonly journal: CaptureJournal
  readonly readProject: () => Promise<ProjectGate>
  readonly readSession: (id: string) => Promise<SessionLogSnapshot>
  readonly liveSessions: () => { header: SessionHeader, seq: number }[]
  readonly report: (status: object) => void
  readonly accept: (turn: CapturedTurn) => boolean

  constructor(
    journal: CaptureJournal,
    readProject: () => Promise<ProjectGate>,
    readSession: (id: string) => Promise<SessionLogSnapshot>,
    liveSessions: () => { header: SessionHeader, seq: number }[],
    report: (status: object) => void,
    accept: (turn: CapturedTurn) => boolean = () => true,
  ) {
    this.journal = journal
    this.readProject = readProject
    this.readSession = readSession
    this.liveSessions = liveSessions
    this.report = report
    this.accept = accept
  }

  observe(header: SessionHeader, seq: number): void {
    if (!this.candidates.has(header.id)) {
      this.candidates.set(header.id, { header, baseline: this.ready ? seq - 1 : null })
    }
  }

  private inScope(header: SessionHeader, workspace: string): boolean {
    if (header.origin === 'subagent' || typeof header.cwd !== 'string') return false
    try { return canonicalWorkspace(header.cwd) === workspace } catch { return false }
  }

  private sameGate(first: ProjectGate, second: ProjectGate): boolean {
    return second.id === first.id && second.capture_enabled === true
      && second.updated_at === first.updated_at && second.root_path === first.root_path
  }

  async tick(): Promise<void> {
    if (this.disposed) return
    const gate = await this.readProject()
    if (this.disposed) return
    if (gate.id !== this.journal.state.projectId) throw new Error('Project identity differs')
    if (!gate.capture_enabled) {
      this.ready = false
      this.report({ state: 'disabled' })
      return
    }
    const workspace = canonicalWorkspace(gate.root_path)
    if (this.journal.bind(workspace, gate.updated_at)) {
      this.ready = false
      for (const candidate of this.candidates.values()) candidate.baseline = null
    }
    const live = this.liveSessions()
    for (const session of live) {
      if (!this.candidates.has(session.header.id)) this.observe(session.header, session.seq)
    }
    const sources = new Map<string, Candidate>()
    for (const cursor of Object.values(this.journal.state.streams)) {
      sources.set(cursor.header.id, { header: cursor.header, baseline: null })
    }
    for (const [id, candidate] of this.candidates) sources.set(id, candidate)

    for (const [id, candidate] of sources) {
      if (this.disposed) return
      if (!this.inScope(candidate.header, workspace)) continue
      try {
        let cursor = this.journal.state.streams[storageKey(id)]
        const current = live.find(session => session.header.id === id)
        // Existing live history is skipped without reading its body on first enable.
        if ((!cursor || cursor.needsBaseline) && current && candidate.baseline === null) {
          this.journal.baseline(current.header, current.seq - 1)
          continue
        }
        const snapshot = await this.readSession(id)
        if (this.disposed) return
        if (sourceIdentity(snapshot.session) !== sourceIdentity(candidate.header) || !this.inScope(snapshot.session, workspace)) {
          throw new Error('Observed source identity changed')
        }
        if (cursor && snapshot.events.length - 1 < cursor.throughSeq) throw new Error('Source log was truncated')
        if (!cursor || cursor.needsBaseline) {
          const baseline = cursor?.needsBaseline || candidate.baseline === null
            ? snapshot.events.length - 1 : candidate.baseline
          cursor = this.journal.baseline(snapshot.session, baseline)
        }
        for (const turn of closedTurns(snapshot, cursor.throughSeq, gate.id)) {
          // Keep retry payloads stable across native hot/cold default normalization.
          turn.sourceHeader = cursor.header
          // Re-check immediately before persisting a body, including during recovery.
          const latest = await this.readProject()
          if (this.disposed) return
          if (!this.sameGate(gate, latest)) {
            this.ready = false
            this.report({ state: 'gate-changed' })
            return
          }
          // Knowledge and Me excerpts and replies stay in the DSH session that requested them.
          const excluded = privateTurnReason(turn)
          if (excluded) {
            this.journal.baseline(cursor.header, turn.endSeq)
            this.report({ state: excluded, sessionId: id, endSeq: turn.endSeq })
            continue
          }
          if (!this.accept(turn)) {
            this.journal.baseline(cursor.header, turn.endSeq)
            this.report({ state: 'skipped-no-user-input', sessionId: id, endSeq: turn.endSeq })
            continue
          }
          this.journal.commit(turn)
          this.report({ state: 'captured', sessionId: id, turn: turn.turn,
            startSeq: turn.startSeq, endSeq: turn.endSeq, endReason: turn.endReason })
        }
      } catch {
        // Do not log thrown backend bodies, source text, or tool arguments.
        this.report({ state: 'source-unavailable', sessionId: id })
      }
    }
    if (!this.ready) this.report({ state: 'ready' })
    this.ready = true
  }

  stop(): void { this.disposed = true }
}
