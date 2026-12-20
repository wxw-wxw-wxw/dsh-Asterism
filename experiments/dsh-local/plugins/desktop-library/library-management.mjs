import { createHash } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { basename } from 'node:path'
import { isLibrarySessionId } from '../prompt-library-id.mjs'
import { boundedJson, projectIdPattern, reply } from '../service-bridge/src/timeline.ts'
import { closedTurns, canonicalWorkspace, privateTurnReason } from '../turn-capture/src/collector.ts'
import { backendJson, BackendError } from '../turn-capture/src/processor.ts'
import { analyzeTurn, buildAnalysisInput, AnalysisInputTooLong } from '../turn-analysis/src/index.ts'

export const managementPath = '/api/memoryhub/library-management'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const usable = header => header && isLibrarySessionId(header.id) && header.cwd && header.origin !== 'subagent'

async function listSources(ctx, signal) {
  const sessions = []
  for (const { header, formatStatus } of await ctx.sessionQuery.listSessions(signal)) {
    if (!usable(header) || formatStatus === 'migration-required') continue
    let workspace
    try { workspace = basename(canonicalWorkspace(header.cwd)) } catch { continue }
    const id = SessionId(header.id)
    const live = ctx.sessions.get(id)
    let title = live && ctx.get('sessionTitle')?.get(live)?.title
    if (!title) {
      try { title = (await ctx.sessionQuery.readTitle(id, signal))?.title } catch { signal.throwIfAborted() }
    }
    sessions.push({ id, workspace, title: typeof title === 'string' ? title.slice(0, 160) : '' })
  }
  return reply({ sessions })
}

// Read from the native session service. A client supplies no path, event text, model or analysis.
async function history(ctx, control, endpoint, key, sid, requestedEnd) {
  const snapshot = await ctx.sessionQuery.readSession(SessionId(sid))
  const header = snapshot.session
  if (!usable(header) || header.id !== sid) throw new Error('Session changed')
  const complete = closedTurns(snapshot, -1, key, requestedEnd)
  const tail = snapshot.events.slice(Math.max(snapshot.inheritedEventCount, (complete.at(-1)?.endSeq ?? -1) + 1))
  const eligible = complete.filter(turn => !privateTurnReason(turn) &&
    turn.events.some(e => e.type === 'user/message' && e.data.source.kind === 'user'))
  const selected = requestedEnd == null ? eligible : eligible.filter(t => t.endSeq === requestedEnd)
  const plan = await backendJson(endpoint('history/plan'), { session_id: sid, workspace: canonicalWorkspace(header.cwd),
    spans: selected.map(t => ({ start: t.startSeq, end: t.endSeq })) })
  if (plan.session_id !== sid || plan.library_id !== key || plan.spans.length !== selected.length) throw new Error()
  const stats = { complete: complete.length, skipped: complete.length - eligible.length,
    unfinished: tail.some(e => e.type === 'turn/start'), deleted: 0, duplicate: 0, conflict: 0,
    unavailable: 0, pending: 0, compact: 0, bytes: 0 }
  const ready = []
  for (const [i, turn] of selected.entries()) {
    const row = plan.spans[i]
    if (turn.startSeq !== row.start || turn.endSeq !== row.end) throw new Error()
    if (['duplicate', 'deleted', 'conflict'].includes(row.state)) { stats[row.state]++; continue }
    if (row.state !== 'ready') throw new Error()
    if (!control.historyReady(sid, row.end)) { stats.pending++; continue }
    if (!turn.modelSelection) { stats.unavailable++; continue }
    const input = { projectId: key, sessionId: sid, current: null, turn }
    let compactText = false, text
    try { text = buildAnalysisInput(input, 48000, true) }
    catch (error) {
      if (!(error instanceof AnalysisInputTooLong)) throw error
      try { text = buildAnalysisInput(input, 48000, true, true) }
      catch { stats.unavailable++; continue }
      compactText = true
      stats.compact++
    }
    stats.bytes += Buffer.byteLength(text)
    // Recompute this proof immediately before dispatch. Later appended turns are outside consent.
    const proof = digest([row.preview, turn])
    ready.push({ input, compactText, preview: row.preview, proof, end: row.end })
  }
  return { name: plan.name, stats, ready }
}

export function managementHandler(ctx, control) {
  const active = new Set()
  const invalid = () => reply({ state: 'invalid' }, 400)
  const conflict = () => reply({ state: 'changed' }, 409)
  return async request => {
    const origin = ctx.memoryhubLibraryBackend()
    if (!origin) return reply({ state: 'offline' }, 503)
    let body
    try { body = await boundedJson(request, 4096) } catch { return invalid() }
    if (!body || request.method !== 'POST' || typeof body.library_id !== 'string'
      || !projectIdPattern.test(body.library_id)) return invalid()
    const { library_id: key, session_id: sid, action } = body
    const endpoint = suffix => new URL('/libraries/' + key + '/' + suffix, origin)
    try {
      if (action === 'sessions') return await listSources(ctx, request.signal)
      if (action === 'impact' || action === 'delete') {
        const plan = await backendJson(endpoint('deletion'))
        if (plan.library_id !== key || !plan.sessions.every(isLibrarySessionId)) return conflict()
        if (action === 'impact') return reply(plan)
        const to = body.replacement_id
        if (plan.protected || body.preview !== plan.preview || body.confirm_name !== plan.name
          || (plan.sessions.length ? !plan.targets.some(t => t.id === to) : to !== null)) return conflict()
        if (active.has(key) || plan.sessions.some(id => active.has(id))) return reply({ state: 'pending' }, 409)
        active.add(key)
        try {
          const result = await control.handoff(plan.sessions, key, to, () => backendJson(endpoint('deletion'),
            { preview: plan.preview, confirm_name: body.confirm_name, replacement_id: to }))
          return result ? reply(result) : reply({ state: 'pending' }, 409)
        } finally { active.delete(key) }
      }
      if (!isLibrarySessionId(sid) || !['preview', 'import'].includes(action)) return invalid()
      if (action === 'preview') {
        const { name, stats, ready } = await history(ctx, control, endpoint, key, sid)
        return reply({ name, stats, ready: ready.map(({ end, proof }) => ({ end, proof })) })
      }
      if (!Number.isSafeInteger(body.end) || typeof body.proof !== 'string') return invalid()
      if (active.has(key) || active.has(sid)) return reply({ state: 'pending' }, 409)
      active.add(sid)
      active.add(key)
      try {
        const { ready } = await history(ctx, control, endpoint, key, sid, body.end)
        const item = ready[0]
        if (!item || item.proof !== body.proof) return conflict()
        const { turn } = item.input
        let analysis
        try {
          const result = await analyzeTurn(ctx, item.input, turn.modelSelection, { compactTools: true,
            compactText: item.compactText, signal: request.signal })
          analysis = result.result
        } catch { return reply({ state: 'analysis' }, 502) }
        request.signal.throwIfAborted()
        if (!control.historyReady(sid, item.end)) return conflict()
        const saved = await backendJson(endpoint('history/turn'), { session_id: sid,
          source_header: turn.sourceHeader, events: turn.events, preview: item.preview, analysis })
        if (saved.session_id !== sid || saved.library_id !== key || saved.end !== item.end) return conflict()
        return reply({ imported: saved.end })
      } finally { active.delete(sid); active.delete(key) }
    } catch (error) {
      if (error instanceof BackendError && [404, 409, 422].includes(error.status)) return conflict()
      return reply({ state: 'unavailable' }, 503)
    }
  }
}
