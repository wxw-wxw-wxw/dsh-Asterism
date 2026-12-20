import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

export const name = 'memoryhub-turn-probe'
export const inject = ['sessions']

export interface ProbeConfig {
  workspace?: string
}

export interface TurnRead {
  sessionId: string
  workspace: string
  turn: number
  startSeq: number
  endSeq: number
  endReason: string
  /** Original committed events, held only during this synchronous notification. */
  events: readonly SessionEvent[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'memoryhub-probe/turn-read'(observation: TurnRead): void
  }
}

interface PendingTurn {
  turn: number
  startSeq: number
  events: SessionEvent[]
}

function canonicalWorkspace(path: string): string {
  const canonical = realpathSync.native(path)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/**
 * Observe future committed turns for one explicitly selected workspace.
 * This probe neither writes memory nor injects or changes model context.
 */
export function apply(ctx: Context, config: ProbeConfig = {}) {
  const workspace = canonicalWorkspace(config.workspace ?? fileURLToPath(
    new URL('../../../test-workspace/', import.meta.url),
  ))
  const pending = new Map<Session, PendingTurn>()
  const scopeMatches = new WeakMap<Session, boolean>()
  const lastSeen = new WeakMap<Session, number>()

  function inScope(session: Session): boolean {
    if (scopeMatches.has(session)) return scopeMatches.get(session)!
    let matches = false
    try {
      matches = typeof session.header.cwd === 'string'
        && canonicalWorkspace(session.header.cwd) === workspace
    } catch {
      // A missing or inaccessible directory does not grant access to its history.
    }
    scopeMatches.set(session, matches)
    return matches
  }

  ctx.on('session/event', (session, event) => {
    if (!inScope(session) || event.seq <= (lastSeen.get(session) ?? -1)) return
    lastSeen.set(session, event.seq)

    if (event.type === 'turn/start') {
      pending.set(session, {
        turn: event.data.turn,
        startSeq: event.seq,
        events: [event],
      })
      return
    }

    const current = pending.get(session)
    if (!current) return // Loading mid-turn must not produce a falsely complete read.
    current.events.push(event)
    if (event.type !== 'turn/end') return
    pending.delete(session)
    if (event.data.turn !== current.turn) return

    const observation: TurnRead = Object.freeze({
      sessionId: session.id,
      workspace,
      turn: current.turn,
      startSeq: current.startSeq,
      endSeq: event.seq,
      endReason: event.data.reason.kind,
      events: Object.freeze(current.events),
    })

    // A closed turn may be cancelled, blocked, or failed; it is not task success.
    // Diagnostics deliberately omit message text, tool arguments and tool output.
    console.info('[memoryhub-turn-probe] turn-read', JSON.stringify({
      sessionId: observation.sessionId,
      turn: observation.turn,
      startSeq: observation.startSeq,
      endSeq: observation.endSeq,
      endReason: observation.endReason,
      steps: current.events.filter(item => item.type === 'step/start').length,
      humanMessages: current.events.filter(item => item.type === 'user/message'
        && item.data.source.kind === 'user').length,
      injectedMessages: current.events.filter(item => item.type === 'user/message'
        && item.data.source.kind !== 'user').length,
      assistantMessages: current.events.filter(item => item.type === 'assistant/message').length,
      toolCalls: current.events.filter(item => item.type === 'tool/call').length,
      toolResults: current.events.filter(item => item.type === 'tool/result').length,
    }))
    ctx.emit('memoryhub-probe/turn-read', observation)
  })

  ctx.on('session/disposed', session => pending.delete(session))
  ctx.effect(() => () => {
    pending.clear()
    console.info('[memoryhub-turn-probe] unloaded')
  })
  console.info('[memoryhub-turn-probe] loaded', JSON.stringify({ workspace }))
}
