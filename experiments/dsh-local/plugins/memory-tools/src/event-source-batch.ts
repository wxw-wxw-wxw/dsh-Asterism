export const MAX_OUTPUT_BYTES = 16384

const maxRecords = 3
const maxExtraReads = 4
const denied = new Set(['not_found', 'not_active', 'scope_denied', 'state_changed'])

/** Combine complete archived records obtained through one scoped event reader. */
export async function eventSourceBatch(args, first, read, signal: AbortSignal) {
  if (args.session_id !== undefined || args.end_seq !== undefined || args.mode === 'summary' || first.truncated) return first
  const primary = first.data
  // A clue can return the tail of a record. Restarting at the event beginning could
  // then deduplicate that record and omit its prefix, so keep its native range.
  if (primary?.text_offset > 0) return first
  const hasSource = first.status === 'ok' && primary?.format === 'visible_source'
  const clueMiss = first.status === 'empty' && primary?.reason_code === 'no_matching_turn' && args.query !== undefined
  const emptyPage = first.status === 'empty' && primary?.read_scope?.kind === 'event_source' && primary.next
  if ((!hasSource && !clueMiss && !emptyPage) || primary?.event_id !== args.event_id || typeof primary.project_id !== 'string') return first
  const eventId = primary.event_id, projectId = primary.project_id
  const fromBeginning = { event_id: eventId, mode: 'source', record_offset: 0 }
  let next = clueMiss || hasSource && primary.read_scope?.kind === 'turn_source' ? fromBeginning : primary.next
  if (!next) return first
  const records = []
  const seen = new Set<string>()
  let metadata = primary
  const pick = source => ({ format: 'visible_source', session_id: source.session_id, event_seq: source.event_seq,
    text: source.text, role: source.role, event_kind: source.event_kind, source_time: source.source_time,
    text_offset: source.text_offset, total_chars: source.total_chars, non_text_omitted: source.non_text_omitted,
    call_id: source.call_id, name: source.name, is_error: source.is_error })
  if (hasSource) {
    records.push(pick(primary))
    seen.add(`${primary.session_id}/${primary.event_seq}`)
  }
  const pack = (cursor, pages) => ({ status: 'ok', truncated: false, notice: first.notice,
    data: { format: 'visible_sources', project_id: projectId, event_id: eventId, title: metadata.title,
      event_type: metadata.event_type, status: metadata.status, phase: metadata.phase,
      occurred_start_at: metadata.occurred_start_at, occurred_end_at: metadata.occurred_end_at,
      version_validity: metadata.version_validity, position_note: metadata.position_note, boundary_note: metadata.boundary_note,
      read_scope: { kind: 'event_source' }, records: pages, next: cursor, at_end_of_range: cursor === null,
      ...(clueMiss ? { clue_matched: false, note: 'The literal clue did not match. These are nearby originals from the selected event. Check which records directly support the answer.' }
        : { note: 'These are separate original records from one event. Cite each relevant record by its session_id and event_seq.' }) } })

  for (let attempt = 0; next && records.length < maxRecords && attempt < maxExtraReads; attempt++) {
    signal.throwIfAborted()
    if (next.event_id !== eventId || next.session_id !== undefined || next.end_seq !== undefined) break
    const page = await read(next, signal)
    if (denied.has(page.status)) return page
    if (!['ok', 'empty'].includes(page.status)) break
    const source = page.data
    if (source?.project_id !== projectId || source?.event_id !== eventId || source.read_scope?.kind !== 'event_source') {
      return { status: 'scope_denied', data: null, truncated: false, notice: first.notice }
    }
    if (source.format === 'visible_source') {
      const key = `${source.session_id}/${source.event_seq}`
      if (page.truncated) break
      if (!seen.has(key)) {
        if (!records.length) metadata = source
        const record = pick(source)
        if (Buffer.byteLength(JSON.stringify(pack(source.next ?? null, [...records, record]))) > MAX_OUTPUT_BYTES) break
        records.push(record)
        seen.add(key)
      }
    }
    next = source.next ?? null
  }
  if (!records.length || hasSource && records.length === 1) return first
  // The native JSON tool requires optional fields to be absent, not undefined.
  return JSON.parse(JSON.stringify(pack(next ?? null, records)))
}
