import { randomUUID } from 'node:crypto'
import type { CapturedTurn } from './journal.ts'

export type ArchiveIssue = 'analysis' | 'interrupted' | 'oversize' | 'too-large' | 'conflict'
  | 'rejected' | 'corrupt' | 'no-model' | 'unavailable' | 'write' | 'uncertain' | 'scope' | 'receipt-conflict'
type Phase = 'paused' | 'queued' | 'analyzing' | 'writing' | 'archived' | 'deleted'
type Status = {
  phase: Phase, turn?: number, endSeq: number, waiting: number,
  issue?: ArchiveIssue, retryId?: string, compact?: boolean
}

/** UI approvals live only in the journal owner. Never expose source or provider content. */
export class ArchiveRecovery {
  private states = new Map<string, Status>()
  private counts = new Map<string, number>()

  begin(turns: CapturedTurn[]) {
    this.counts.clear()
    for (const { sourceHeader: { id } } of turns) this.counts.set(id, (this.counts.get(id) ?? 0) + 1)
  }

  status(id: string) {
    const status = this.states.get(id)
    return status ? { ...status } : { phase: 'waiting' as const }
  }

  request(id: string, retryId: string) {
    const previous = this.states.get(id)
    if (!retryId || previous?.phase !== 'paused' || previous.retryId !== retryId) return false
    this.states.set(id, { ...previous, phase: 'queued', retryId: undefined })
    return true
  }

  approved(turn: CapturedTurn, issue: ArchiveIssue) {
    const previous = this.states.get(turn.sourceHeader.id)
    return previous?.phase === 'queued' && previous.endSeq === turn.endSeq && previous.issue === issue
  }

  set(turn: CapturedTurn, phase: Phase, issue?: ArchiveIssue, compact = false) {
    const id = turn.sourceHeader.id
    const waiting = Math.max(0, (this.counts.get(id) ?? 1) - 1)
    if (phase === 'archived' || phase === 'deleted') this.counts.set(id, waiting)
    const prev = this.states.get(id)
    const retryable = issue && ['analysis', 'interrupted', 'oversize', 'conflict', 'write', 'uncertain'].includes(issue)
    const retryId = retryable && phase === 'paused'
      ? (prev?.endSeq === turn.endSeq && prev.issue === issue ? prev.retryId : undefined) ?? randomUUID()
      : undefined
    const number = Number.isSafeInteger(turn.turn) ? turn.turn : undefined
    this.states.set(id, { phase, turn: number, endSeq: turn.endSeq, waiting, issue, retryId, compact })
  }

  corrupt(id: string) {
    this.states.set(id, { phase: 'paused', turn: 0, endSeq: -1, waiting: 0, issue: 'corrupt' })
  }
}

/** Accept legacy markers as well. Never forward an arbitrary stored error string. */
export function analysisIssue(job: { version: number, state: string, reason?: string }): ArchiveIssue {
  if (job.version !== 1) return 'corrupt'
  if (job.state === 'running') return 'interrupted'
  if (job.state === 'blocked') return job.reason === 'rejected' ? 'rejected' : 'conflict'
  if (job.state !== 'failed') return 'corrupt'
  if (job.reason === 'oversize' || job.reason === 'too-large') return job.reason
  return 'analysis'
}
