import { MAX_OUTPUT_BYTES } from './client.ts'

// Follow a literal code, such as MX-73V8K or sweep.6q31, found in a directory result.
const referencePattern = /^[A-Za-z][A-Za-z0-9]{0,23}[-_.](?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{1,32}$/
const literalReferences = text => (text.match(/[A-Za-z0-9_.-]+/g) ?? [])
  .map(token => token.replace(/\.+$/, '')).filter(token => referencePattern.test(token))
const phrase = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')

function directoryPattern(query) {
  const keyword = phrase(query)
  const word = '[\\p{Script=Latin}\\p{Number}_]'
  // Keep Latin names whole without requiring spaces next to Han text.
  const start = /^[\p{Script=Latin}\p{Number}_]/u.test(keyword) ? `(?<!${word})` : ''
  const end = /[\p{Script=Latin}\p{Number}_]$/u.test(keyword) ? `(?!${word})` : ''
  return new RegExp(start + RegExp.escape(keyword) + end, 'u')
}

function directoryExcerpts(hit, keyword) {
  const paragraphs = hit.text.split(/\r?\n[ \t]*\r?\n/)
  return paragraphs.flatMap((paragraph, index) => {
    // Join wrapped Han words within one paragraph, matching the server's CJK lookup behavior.
    const joined = paragraph.replace(/(\p{Script=Han})[ \t]*\r?\n[ \t]*(?=\p{Script=Han})/gu, '$1')
    if (!keyword.test(phrase(joined))) return []
    const next = paragraphs[index + 1]
    // A standalone Markdown heading labels the first body paragraph directly below it.
    if (/\.md$/i.test(hit.filename) && next && /^ {0,3}#{1,6}[ \t]+[^\r\n]+$/.test(paragraph.trimEnd())
      && !/^ {0,3}#{1,6}[ \t]+/.test(next)) return [paragraph, next]
    return [paragraph]
  })
}

export async function followReference(search, stillInScope, query, slotsRemaining, checkSources) {
  const result = await lookup(search, stillInScope, query, checkSources)
  if (!stillInScope() || result.status === 'scope_denied') return { status: 'scope_denied' }
  const value = { ...result, search_slots_used: 2 - slotsRemaining() }
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_OUTPUT_BYTES ? value
    : { status: 'budget_exceeded', search_slots_used: value.search_slots_used }
}

async function lookup(search, stillInScope, query, checkSources) {
  const first = await search(query)
  if (!stillInScope() || first.status === 'scope_denied' || first.status === 'not_found') return { status: 'scope_denied' }
  if (first.status === 'empty') return { status: 'reference_not_found' }
  if (first.status !== 'ok') return { status: 'reference_search_failed', search_status: first.status }
  // Search can fall back to one term or a filename match. Neither establishes the directory entry.
  const keyword = directoryPattern(query)
  const entries = first.data.matches.map(hit => ({ hit, excerpts: directoryExcerpts(hit, keyword) }))
    .filter(entry => entry.excerpts.length)
  const matches = entries.map(entry => entry.hit)
  if (!matches.length) return { status: 'reference_not_found', data: { reason: 'directory_keyword_not_in_passage' },
    notice: 'The retrieved passages do not contain the selected directory keyword. Ask for the entry name as written in the document.' }
  const identifiers = new Map(entries.flatMap(entry => entry.excerpts.flatMap(literalReferences))
    .map(code => [code.toLowerCase(), code]))
  if (identifiers.size === 0) return { status: 'reference_not_found', data: { directory_matches: matches } }
  if (identifiers.size > 1) return { status: 'reference_ambiguous',
    data: { candidates: [...identifiers.values()], directory_matches: matches } }
  const [[normalized, identifier]] = identifiers

  const second = await search(identifier)
  if (!stillInScope() || second.status === 'scope_denied' || second.status === 'not_found') return { status: 'scope_denied' }
  const firstCitations = new Set(first.data.matches.map(hit => hit.citation_id))
  const detailMatches = (second.data?.matches ?? []).filter(hit => !firstCitations.has(hit.citation_id)
    && literalReferences(hit.text).some(code => code.toLowerCase() === normalized))
  const freshness = await checkSources([...matches, ...detailMatches])
  if (!stillInScope() || freshness === 'scope_denied') return { status: 'scope_denied' }
  if (freshness === 'source_version_changed') return { status: 'reference_source_changed', data: { reason: freshness },
    notice: 'A source was replaced or deleted during lookup. Ask the user to start a new lookup.' }
  if (freshness !== 'current') return { status: 'reference_source_check_failed',
    notice: 'The current source versions could not be verified. Ask the user to start a new lookup.' }
  if (second.status !== 'ok' && second.status !== 'empty') {
    return { status: 'reference_search_failed', data: { identifier, search_status: second.status, directory_matches: matches } }
  }
  return { status: detailMatches.length ? 'ok' : 'reference_unresolved',
    data: { identifier, directory_matches: matches, reference_matches: detailMatches } }
}
