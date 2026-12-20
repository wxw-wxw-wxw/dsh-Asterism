import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { MAX_OUTPUT_BYTES } from '../plugins/memory-tools/src/client.ts'

const excerptBytes = 384
const maxAdditional = 4

/** Keep the first identical excerpt in call order within the same turn and source scope. */
export function deduplicateSentenceSearches(searches) {
  const earlier = []
  return searches.map(search => {
    const additional = search.additional.filter(hit => !earlier.some(prior =>
      isDeepStrictEqual(prior.scope, search.scope) && isDeepStrictEqual(prior.hit, hit)))
    earlier.push(...additional.map(hit => ({ scope: search.scope, hit })))
    return { ...search, additional }
  })
}

function isExcerptOf(hit, source) {
  const { excerpt, text, start_line, end_line, ...locator } = hit
  const { text: original, start_line: start, end_line: end, ...originalLocator } = source
  if (!isDeepStrictEqual(locator, originalLocator) || source.is_current !== true
    || !(start <= start_line && start_line <= end_line && end_line <= end)) return false
  const slice = original.split('\n').slice(start_line - start, end_line - start + 1).join('\n')
  return Boolean(text && Buffer.byteLength(text) <= excerptBytes && slice.includes(text))
}

/** Check an excerpt against the current cited chunk without treating cropped text as the whole chunk. */
export function matchesExcerpt(hit, source) {
  assert.ok(isExcerptOf(hit, source), 'Excerpt does not match the cited current chunk and line range')
}

/** Recognize the complete import header and navigation bar in the frozen Markdown format. */
export function isPurePageNavigation(source) {
  if (source.start_line !== 1 || !source.filename.endsWith('.md')) return false
  const lines = source.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return lines.length === 4 && lines[0] === `# ${source.filename.slice(0, -3)}`
    && /^Source: https?:\/\/\S+$/.test(lines[1]) && /^\|\s*[^|]+$/.test(lines[2])
    && /^\|\s*Prev\s*\|\s*Up\s*\|\s*[^|\s][^|]*?\s*\|\s*Home\s*\|\s*Next\s*\|?$/.test(lines[3])
}

/** Cover an excerpt only with a complete result already visible or delivered in the same batch. */
export function omitCoveredSentenceExcerpts(searches, batches) {
  assert.ok(batches.every(size => Number.isInteger(size) && size > 0))
  assert.equal(batches.reduce((sum, size) => sum + size, 0), searches.length)
  const filtered = []
  for (const size of batches) {
    const first = filtered.length
    const available = searches.slice(0, first + size)
    for (const search of available.slice(first)) {
      const additional = search.additional.filter(hit => !available.some(source => source !== search
        && isDeepStrictEqual(source.scope, search.scope) && source.baseline.some(full => isExcerptOf(hit, full))))
      filtered.push({ ...search, additional })
    }
  }
  return filtered
}

/** Preserve the native receipt and append verified excerpts to its model-facing content. */
export function projectSentenceResult(original, item, enabled) {
  const data = JSON.parse(original)
  assert.ok(['ok', 'empty'].includes(data.status))
  assert.deepEqual(data.data.matches, item.baseline, item.args.query)
  assert.deepEqual(data.data.source_scope, Object.keys(item.scope).length ? { ...item.scope, status: 'present' } : undefined)
  assert.ok(item.additional.length <= maxAdditional)
  const ids = new Set(data.data.matches.map(hit => hit.citation_id))
  for (const hit of item.additional) {
    assert.ok(!ids.has(hit.citation_id) && Buffer.byteLength(hit.text) <= excerptBytes)
    assert.ok(Object.entries(item.scope).every(([field, value]) => hit[field] === value))
    ids.add(hit.citation_id)
  }
  const extra = enabled ? item.additional.length : 0
  if (extra) data.data.matches.push(...item.additional.map(hit => ({ ...hit, excerpt: true })))
  const text = extra ? JSON.stringify(data) : original
  const bytes = Buffer.byteLength(text)
  assert.ok(bytes <= MAX_OUTPUT_BYTES)
  return { text, bytes, extra }
}

/** Fail the isolated turn before dispatch if any planned result was lost at the native model boundary. */
export function verifySentenceResults(options, evidence) {
  assert.equal(options.tools?.length ?? 0, 0)
  const messages = options.messages.filter(message => message.role === 'tool')
  assert.equal(messages.length, evidence.size)
  const ids = new Set()
  return messages.map(message => {
    const record = evidence.get(message.toolCallId)
    assert.ok(record && !ids.has(message.toolCallId) && !message.isError)
    ids.add(message.toolCallId)
    assert.deepEqual(message.content, [{ type: 'text', text: record.text }])
    return { id: message.toolCallId, bytes: record.bytes, extra: record.extra }
  })
}
