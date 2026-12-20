import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'

export interface CapturedTurn {
  version: 1
  projectId: string
  sourceHeader: SessionHeader
  turn: number
  startSeq: number
  endSeq: number
  endReason: string
  events: readonly SessionEvent[]
  modelSelection?: ModelSelection
}

export interface StreamCursor {
  header: SessionHeader
  throughSeq: number
  needsBaseline: boolean
}

interface JournalState {
  version: 1
  projectId: string
  rootPath: string | null
  revision: string | null
  streams: Record<string, StreamCursor>
}

export function identity(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(identity).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${identity(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function storageKey(id: string): string {
  return createHash('sha256').update(id).digest('hex')
}

/** Native cold persistence materializes absent delegationDepth as its default zero. */
export function sourceIdentity(header: SessionHeader): string {
  return identity({ ...header, delegationDepth: header.delegationDepth ?? 0 })
}

/** Publish complete JSON; an unconfirmed write never advances an in-memory cursor. */
export function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  if (identity(JSON.parse(readFileSync(path, 'utf8'))) !== identity(value)) {
    throw new Error('Capture journal readback failed')
  }
}

/** Local pending-input journal, not the formal SQLite event store. One owner per project. */
export class CaptureJournal {
  readonly directory: string
  readonly statePath: string
  readonly lockPath: string
  state: JournalState
  private lockFd: number
  private closed = false

  constructor(root: string, projectId: string) {
    this.directory = join(root, storageKey(projectId))
    this.statePath = join(this.directory, 'state.json')
    this.lockPath = join(this.directory, 'owner.lock')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    if (existsSync(this.lockPath)) {
      const owner = JSON.parse(readFileSync(this.lockPath, 'utf8'))
      if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error('Invalid capture owner')
      let alive = true
      try { process.kill(owner.pid, 0) } catch (error) {
        if (error.code === 'ESRCH') alive = false
        else throw error
      }
      if (alive) throw new Error('This project capture journal already has a live owner')
      unlinkSync(this.lockPath)
    }
    this.lockFd = openSync(this.lockPath, 'wx', 0o600)
    try {
      writeFileSync(this.lockFd, JSON.stringify({ pid: process.pid }))
      fsyncSync(this.lockFd)
      this.state = existsSync(this.statePath)
        ? JSON.parse(readFileSync(this.statePath, 'utf8'))
        : { version: 1, projectId, rootPath: null, revision: null, streams: {} }
      if (this.state.version !== 1 || this.state.projectId !== projectId
        || !this.state.streams || typeof this.state.streams !== 'object'
        || Array.isArray(this.state.streams)
        || (this.state.rootPath !== null && typeof this.state.rootPath !== 'string')
        || (this.state.revision !== null && typeof this.state.revision !== 'string')) {
        throw new Error('Invalid capture checkpoint')
      }
      for (const [key, cursor] of Object.entries(this.state.streams)) {
        if (!cursor.header || typeof cursor.header.id !== 'string' || key !== storageKey(cursor.header.id)
          || !Number.isSafeInteger(cursor.throughSeq) || cursor.throughSeq < -1
          || typeof cursor.needsBaseline !== 'boolean') throw new Error('Invalid stream checkpoint')
      }
    } catch (error) {
      this.close()
      throw error
    }
  }

  publish(next: JournalState): void {
    if (this.closed) throw new Error('Capture journal is closed')
    atomicJson(this.statePath, next)
    this.state = next
  }

  bind(rootPath: string, revision: string): boolean {
    if (this.state.rootPath !== null && this.state.rootPath !== rootPath) {
      throw new Error('Project directory changed; capture requires review')
    }
    if (this.state.revision === revision) return false
    const next = structuredClone(this.state)
    next.rootPath = rootPath
    next.revision = revision
    for (const cursor of Object.values(next.streams)) cursor.needsBaseline = true
    this.publish(next)
    return true
  }

  baseline(header: SessionHeader, throughSeq: number): StreamCursor {
    const key = storageKey(header.id)
    const previous = this.state.streams[key]
    if (previous && (sourceIdentity(previous.header) !== sourceIdentity(header) || throughSeq < previous.throughSeq)) {
      throw new Error('Source header or log prefix changed')
    }
    const next = structuredClone(this.state)
    next.streams[key] = { header: previous?.header ?? header, throughSeq, needsBaseline: false }
    this.publish(next)
    return this.state.streams[key]
  }

  turnPath(turn: CapturedTurn): string {
    return join(this.directory, storageKey(turn.sourceHeader.id), `turn-${turn.startSeq}-${turn.endSeq}.json`)
  }

  pending(onInvalid?: (sessionId: string) => void): CapturedTurn[] {
    const result: CapturedTurn[] = []
    for (const [key, cursor] of Object.entries(this.state.streams)) {
      const directory = join(this.directory, key)
      if (!existsSync(directory)) continue
      const streamTurns: CapturedTurn[] = []
      try {
        for (const name of readdirSync(directory)) {
          if (!/^turn-\d+-\d+\.json$/.test(name)) continue
          const turn = JSON.parse(readFileSync(join(directory, name), 'utf8')) as CapturedTurn
          if (turn.version !== 1 || turn.projectId !== this.state.projectId
            || sourceIdentity(turn.sourceHeader) !== sourceIdentity(cursor.header)
            || storageKey(turn.sourceHeader.id) !== key
            || !Number.isSafeInteger(turn.startSeq) || !Number.isSafeInteger(turn.endSeq)
            || turn.startSeq < 0 || turn.endSeq <= turn.startSeq
            || name !== `turn-${turn.startSeq}-${turn.endSeq}.json`
            || !Array.isArray(turn.events) || turn.events.length !== turn.endSeq - turn.startSeq + 1
            || turn.events.some((event, index) => event.seq !== turn.startSeq + index)
            || turn.events[0].type !== 'turn/start' || turn.events.at(-1).type !== 'turn/end') {
            throw new Error('Invalid pending turn')
          }
          // A raw copy may precede its failed cursor commit. Capture must finish that
          // commit first, otherwise acknowledgement could erase its recovery evidence.
          if (turn.endSeq <= cursor.throughSeq) streamTurns.push(turn)
        }
      } catch (error) {
        if (!onInvalid) throw error
        onInvalid(cursor.header.id)
        continue
      }
      result.push(...streamTurns)
    }
    return result.sort((a, b) => a.sourceHeader.id.localeCompare(b.sourceHeader.id) || a.startSeq - b.startSeq)
  }

  commit(turn: CapturedTurn): void {
    const key = storageKey(turn.sourceHeader.id)
    const cursor = this.state.streams[key]
    if (turn.projectId !== this.state.projectId || !cursor || cursor.needsBaseline
      || sourceIdentity(cursor.header) !== sourceIdentity(turn.sourceHeader) || turn.startSeq <= cursor.throughSeq) {
      throw new Error('Turn does not follow the enrolled stream')
    }
    const path = this.turnPath(turn)
    mkdirSync(join(this.directory, key), { recursive: true, mode: 0o700 })
    if (existsSync(path)) {
      if (identity(JSON.parse(readFileSync(path, 'utf8'))) !== identity(turn)) {
        throw new Error('An existing pending turn cannot be overwritten')
      }
    } else {
      atomicJson(path, turn)
    }
    // The raw copy must be durable and readable before this watermark is published.
    const next = structuredClone(this.state)
    next.streams[key].throughSeq = turn.endSeq
    this.publish(next)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    closeSync(this.lockFd)
    unlinkSync(this.lockPath)
  }
}
