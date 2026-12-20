// Technical references can describe an API but cannot establish private deployment values.
const privateDetail = /生产|线上|上线|部署|实测|实配|实际|过去|我们|本服务|本项目|当前服务|本地|\b(?:prod|production|deployment|deployed|our|p\d{2,3}|localhost)\b/i
const product = /\b(?:postgresql|gin|go)\b/gi
const syntaxIntent = /语法|文法|(?:能|可以)[^。？?\n]{0,18}运行|\b(?:syntax|grammar|synopsis)\b/i

/** Look up a grammar only for explicit syntax questions with an existing edition filter. */
export function wantsPostgresSyntax(question: string, query: string, editionProduct?: string): boolean {
  if (editionProduct !== 'postgresql' || privateDetail.test(question) || privateDetail.test(query)) return false
  return syntaxIntent.test(question) || syntaxIntent.test(query)
}

/** Restrict partial matches to products named by the user, preferring the current subquery. */
export function coverageProducts(question: string, query: string, editionProduct?: string): string[] {
  if (privateDetail.test(question) || privateDetail.test(query) || !query.trim().includes(' ')) return []
  if (editionProduct) return ['postgresql', 'go', 'gin'].includes(editionProduct) ? [editionProduct] : []
  const named = new Set((question.match(product) ?? []).filter(term => term !== 'go').map(term => term.toLowerCase()))
  if (!named.size) return []
  const requested = new Set((query.match(product) ?? []).map(term => term.toLowerCase()))
  return [...named].filter(name => !requested.size || requested.has(name))
}
