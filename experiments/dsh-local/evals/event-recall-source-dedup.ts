import { sha256 } from './memory-recall.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The isolated run uses the authorized, default session binding in both arms. */
export async function readSourceRevision(origin, sessionId, eventId, projectId, signal) {
  if (!uuid.test(eventId ?? '')) return null
  const path = `/session-library-bindings/${encodeURIComponent(sessionId)}/events/${eventId}`
  try {
    const response = await fetch(new URL(path, origin), { signal, cache: 'no-store', redirect: 'error' })
    if (response.status === 404) { await response.body?.cancel(); return { missing: true } }
    if (!response.ok) { await response.body?.cancel(); return null }
    const event = await response.json()
    return event.id === eventId && event.project_id === projectId && event.status === 'active' && event.phase === 'sealed'
      && typeof event.updated_at === 'string' && event.updated_at
      ? { eventId, projectId, revision: event.updated_at } : null
  } catch { signal.throwIfAborted(); return null }
}

const originals = data => data?.format === 'visible_sources' ? data.records : [data]

function sourceKey(result, source, snapshot) {
  if (!snapshot?.revision || result?.status !== 'ok' || result.data?.event_id !== snapshot.eventId
    || result.data.project_id !== snapshot.projectId || source?.format !== 'visible_source'
    || typeof source.session_id !== 'string' || !Number.isSafeInteger(source.event_seq)
    || !Number.isSafeInteger(source.text_offset) || typeof source.text !== 'string' || !source.text) return null
  return sha256(JSON.stringify([snapshot.projectId, snapshot.eventId, snapshot.revision, source.session_id,
    source.event_seq, source.text_offset, source.total_chars, source.text]))
}

/** Rebuild visibility from the exact new model input, so compaction can remove dedup eligibility. */
export function visibleOriginals(messages, revisions) {
  const seen = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool' || message.isError || message.content?.length !== 1 || message.content[0].type !== 'text') continue
    const snapshot = revisions.get(message.toolCallId)
    if (!snapshot) continue
    let result
    try { result = JSON.parse(message.content[0].text) } catch { continue }
    for (const source of originals(result?.data)) {
      const key = sourceKey(result, source, snapshot)
      if (key) seen.add(key)
    }
  }
  return seen
}

/** Preserve continuation even when replacing exact repeats in a mixed batch. */
export function deduplicateOriginals(result, snapshot, seen) {
  const data = result?.data
  const unchanged = { value: result, records: 0, characters: 0, savedBytes: 0 }
  if (!seen.size || result?.status !== 'ok' || !data) return unchanged
  let records = 0, characters = 0
  const compact = originals(data).map(source => {
    if (!seen.has(sourceKey(result, source, snapshot))) return source
    records++
    characters += Array.from(source.text).length
    return { format: 'visible_source_reference', session_id: source.session_id, event_seq: source.event_seq,
      text_offset: source.text_offset, total_chars: source.total_chars, ...(source.role && { role: source.role }) }
  })
  if (!records) return unchanged
  const common = { event_id: data.event_id, project_id: data.project_id, read_scope: data.read_scope,
    next: data.next, at_end_of_range: data.at_end_of_range, event_followup: data.event_followup,
    note: 'Source references repeat exact original text already present in this context. Follow next for unread material.' }
  const proposed = JSON.stringify({ ...result, data: data.format === 'visible_sources'
    ? { ...data, records: compact, note: common.note } : { ...common, ...compact[0] } })
  const savedBytes = Buffer.byteLength(JSON.stringify(result)) - Buffer.byteLength(proposed)
  return savedBytes > 0 ? { value: JSON.parse(proposed), records, characters, savedBytes } : unchanged
}
