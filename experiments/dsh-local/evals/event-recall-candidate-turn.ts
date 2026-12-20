import { canonicalWorkspace } from '../plugins/turn-capture/src/collector.ts'
import { MAX_OUTPUT_BYTES, visibleRecord } from '../plugins/memory-tools/src/client.ts'
import { exactTurnRead } from './event-recall-turn-followup.ts'

const scanLimit = 32
const sessionPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,254}$/

export function unreadTurnCandidates(records, projectId, eventId, current, readPositions) {
  if (!Array.isArray(records) || records.length > scanLimit) return []
  const turns = []
  let open
  for (const record of records) {
    const { project_id, event_id, dsh_session_id: session, event_seq: seq, raw_event: raw } = record
    if (project_id !== projectId || event_id !== eventId || !sessionPattern.test(session) || !Number.isSafeInteger(seq) || seq < 0
      || raw?.seq !== seq) return []
    if (raw.type === 'turn/start') open = { session, start: seq, positions: [] }
    if (!open || session !== open.session) { open = undefined; continue }
    if (visibleRecord(raw)?.text) open.positions.push(seq)
    if (raw.type !== 'turn/end') continue
    if (open.positions.some(position => !readPositions.includes(`${session}/${position}`))) {
      const sameTurn = session === current.session_id && seq === current.end_seq
      if (!sameTurn) turns.push({ session_id: session, start_seq: open.start, end_seq: seq })
    }
    open = undefined
  }
  return turns.sort((a, b) => Number(b.session_id === current.session_id && b.start_seq > current.end_seq)
    - Number(a.session_id === current.session_id && a.start_seq > current.end_seq))
}

/** Resolve exact native turn requests against the same isolated, bound event before exposing metadata. */
export async function candidateTurnFollowup(hinted, args, options) {
  const { data } = hinted
  const { origin, sessionId, workspace, readPositions, signal } = options
  const base = new URL(`/session-library-bindings/${encodeURIComponent(sessionId)}`, origin)
  const event = `${base.pathname}/events/${encodeURIComponent(args.event_id)}`
  const read = async path => {
    const response = await fetch(new URL(path, origin), { cache: 'no-store', redirect: 'error', signal })
    if (!response.ok) { await response.body?.cancel(); return null }
    return response.json()
  }
  const sameBinding = binding => binding?.session_id === sessionId && binding.library?.id === data.project_id
    && typeof binding.workspace_root === 'string' && canonicalWorkspace(binding.workspace_root) === canonicalWorkspace(workspace)
  const sameEvent = entry => entry?.id === args.event_id && entry.project_id === data.project_id
    && entry.status === 'active' && entry.phase === 'sealed' && typeof entry.updated_at === 'string'
  const binding = await read(base.pathname)
  if (!sameBinding(binding)) return null
  const entry = await read(event)
  if (!sameEvent(entry)) return null
  const records = await read(`${event}/records?limit=${scanLimit}`)
  const pool = unreadTurnCandidates(records, data.project_id, args.event_id, data.read_scope, readPositions)
  const candidates = []
  for (const candidate of pool.slice(0, 2)) {
    const turn = await read(`${event}/turns/${encodeURIComponent(candidate.session_id)}/${candidate.end_seq}`)
    if (turn?.project_id !== data.project_id || turn.event_id !== args.event_id || turn.session_id !== candidate.session_id
      || turn.start_seq !== candidate.start_seq || turn.end_seq !== candidate.end_seq) continue
    candidates.push({ event_id: args.event_id, mode: 'source', session_id: candidate.session_id, end_seq: candidate.end_seq })
  }
  const latest = await read(event)
  if (!sameEvent(latest) || latest.updated_at !== entry.updated_at || !sameBinding(await read(base.pathname))) return null
  if (!candidates.length) return hinted
  const offered = { ...hinted, data: { ...data, event_followup: { candidates, note:
    'Only this turn ended. If a requested fact still lacks evidence and other turns are allowed, call memory_read with an exact candidate request. These unseen turns are optional leads, not evidence. Cite only original text you actually read.' } } }
  return Buffer.byteLength(JSON.stringify(offered)) <= MAX_OUTPUT_BYTES ? offered : hinted
}

/** Tell the model to assess coverage only after a real, complete candidate page was returned. */
export function withCandidateAnswerCue(result, args, candidates) {
  const data = result?.data
  const scope = data?.read_scope
  if (result?.status !== 'ok' || result.truncated !== false || data?.format !== 'visible_source'
    || scope?.kind !== 'turn_source' || scope.session_id !== data.session_id || data.at_end_of_range !== true || data.next !== null
    || typeof data.text !== 'string' || !data.text.trim()
    || !candidates.some(candidate => exactTurnRead(candidate, 'memory_read', args) && data.event_id === candidate.event_id
      && data.session_id === candidate.session_id && scope.end_seq === candidate.end_seq)) return result
  const guidance = { ...result, data: { ...data, answer_check:
    'Check each part the user asked against the originals already visible. If every part has evidence, answer now with citations and the requested explanation. If a part is still missing, look up only that part. Do not reread a fully received source just to reconfirm it.' } }
  return Buffer.byteLength(JSON.stringify(guidance)) <= MAX_OUTPUT_BYTES ? guidance : result
}
