import { MAX_OUTPUT_BYTES } from '../plugins/memory-tools/src/client.ts'

const sources = data => data?.format === 'visible_sources' ? data.records : [data]

/** Summarize only original text in the current model input and the result being returned. */
export function withReadProgress(result, messages) {
  const data = result?.data
  if (result?.status !== 'ok' || !['visible_source', 'visible_sources'].includes(data?.format)) return result
  const pages = []
  for (const message of messages) {
    if (message.role !== 'tool' || message.isError || message.content?.length !== 1 || message.content[0].type !== 'text') continue
    let older
    try { older = JSON.parse(message.content[0].text) } catch { continue }
    if (older?.status === 'ok' && older.data?.event_id === data.event_id && older.data?.project_id === data.project_id) {
      pages.push(...sources(older.data))
    }
  }
  pages.push(...sources(data))
  const records = new Map<string, any>()
  for (const page of pages) {
    if (page?.format !== 'visible_source' || typeof page.session_id !== 'string' || !Number.isSafeInteger(page.event_seq)
      || !Number.isSafeInteger(page.text_offset) || typeof page.text !== 'string' || !page.text) continue
    const key = `${page.session_id}/${page.event_seq}`
    const entry = records.get(key) ?? { session_id: page.session_id, event_seq: page.event_seq, spans: [] }
    entry.spans.push([page.text_offset, page.text_offset + Array.from(page.text).length])
    records.delete(key)
    records.set(key, entry)
  }
  if (!records.size) return result
  const shown = [...records.values()].slice(-4).map(entry => {
    const merged: number[][] = []
    for (const [start, end] of entry.spans.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1)
      if (last && start <= last[1]) last[1] = Math.max(last[1], end)
      else merged.push([start, end])
    }
    return { ...entry, spans: merged }
  })
  const value = { ...result, data: { ...data, read_progress: { shown, offset_unit: 'Unicode code points, [start,end)',
    note: data.next
      ? 'These ranges already have original text in this conversation. If more text is needed, copy all fields of data.next, including record_offset and text_offset. Do not restart a displayed range.'
      : 'These ranges already have original text in this conversation. This scope has no next page. If a specific detail is still missing, look for that detail in an allowed range. Do not restart a displayed range.' } } }
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_OUTPUT_BYTES ? value : result
}
