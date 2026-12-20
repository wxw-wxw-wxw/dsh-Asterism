export type KnowledgeSourceScope = { product: string, release: string }

const numericRelease = String.raw`[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}`
const releaseBoundary = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9])`
const releasePrefix = String.raw`(?:version\s*|版本\s*|v\s*)?`
const products = 'postgresql|pg|go|gin'
const versionMention = new RegExp(String.raw`(?<![A-Za-z0-9_.])(${products})\s*(?:的\s*)?${releasePrefix}(${numericRelease})${releaseBoundary}`, 'gi')
const joinedVersion = new RegExp(String.raw`^\s*(和|与|及|、|对比|versus\b|vs\.?\s*|and\b|/)\s*(?:(${products})\s*)?${releasePrefix}(${numericRelease})${releaseBoundary}`, 'i')
const quantity = /^\s*(?:个|条|行|列|页|位|份|项|次|秒|毫秒|workers?\b|rows?\b|queries\b|steps?\b|seconds?\b)/i
const englishSource = 'documentation|docs?|documents?|manuals?|guides?|references?'
const sourceAfter = new RegExp(String.raw`^\s*[\x60”"」]?\s*(?:(?:版\s*)?(?:的\s*)?(?:官方\s*)?(?:文档|手册|指南|参考资料|资料)|(?:['’]s\s*)?(?:official\s+)?(?:${englishSource})\b)`, 'i')
const sourceBefore = new RegExp(String.raw`(?:\b(?:${englishSource})\s+(?:for|of)|(?:资料|文档|手册)版本\s*(?:为|是|[:：]))\s*[\x60“"「]?\s*$`, 'i')
const sourceNegation = /(?:(?:不要|不用|无需|别)\s*(?:(?:按|看|查(?:阅|询)?|参考|引用)\s*)?|\b(?:do\s+not|don't|never)\s+(?:use|consult|cite|search)\s+(?:the\s+)?)\s*[\x60“"「]?\s*$/i
const compareRequest = /对比|比较|对照|区别|差异|两版|两个版本|各版本|分别(?:判断|说明|回答)|\b(?:compare|comparison|versus|difference(?:s)?|both\s+versions)\b/i
const strongJoin = /^(?:对比|versus|vs\.?)$/i
const comparisonFollowup = /^\s*(?:两版|两个版本|各版本|(?:请\s*)?分别(?:判断|说明|回答)|(?:能否|是否)\s*(?:在两边\s*)?(?:都|分别)|both\s+versions\b)/i
const runtimeBefore = /(?:运行在|部署在|环境是|环境为|兼容|适配|使用)\s*$|\b(?:running|deployed|compatible)\s+(?:(?:on|with|to)\s+)?$/i
const canonicalProduct = (value: string) => value.trim().toLowerCase().replace(/^pg$/, 'postgresql')

/** Scope current Knowledge searches using explicit source editions or same-product comparisons. */
export function knowledgeSourceScopes(question: string): KnowledgeSourceScope[] {
  const scopes = new Map<string, KnowledgeSourceScope>()
  const clauses = question.split(/(?<=[。！？?!；;，,])|\r?\n/)
  const add = (product: string, releases: Iterable<string>) => {
    for (const release of releases) scopes.set(`${product}/${release}`, { product, release })
  }
  for (const [index, clause] of clauses.entries()) {
    const comparison = compareRequest.test(clause) || comparisonFollowup.test(clauses[index + 1] ?? '')
    const mentioned = new Map<string, Set<string>>()
    let consumed = 0
    for (const match of clause.matchAll(versionMention)) {
      if (match.index! < consumed) continue
      const product = canonicalProduct(match[1])
      const before = clause.slice(0, match.index)
      const after = clause.slice(match.index! + match[0].length)
      if (quantity.test(after)) continue
      let remaining = after, strong = false
      const releases = new Set([match[2]])
      for (let next = joinedVersion.exec(remaining); next; next = joinedVersion.exec(remaining)) {
        if (next[2] && canonicalProduct(next[2]) !== product) break
        const following = remaining.slice(next[0].length)
        if (quantity.test(following)) break
        strong ||= strongJoin.test(next[1].trim())
        releases.add(next[3])
        remaining = following
      }
      consumed = clause.length - remaining.length
      if (sourceNegation.test(before)) continue
      if (sourceAfter.test(after) || sourceAfter.test(remaining) || sourceBefore.test(before) || strong) add(product, releases)
      if (comparison && (releases.size > 1 || !runtimeBefore.test(before))) {
        const editions = mentioned.get(product) ?? new Set<string>()
        for (const release of releases) editions.add(release)
        mentioned.set(product, editions)
      }
    }
    for (const [product, releases] of mentioned) if (releases.size > 1) add(product, releases)
  }
  return [...scopes.values()]
}

/** Undefined is unrestricted. Null means that the tool failed to select an allowed scope. */
export function selectKnowledgeSource(scopes: KnowledgeSourceScope[], product: unknown, release: unknown) {
  if (!scopes.length) return undefined
  if (product === undefined && release === undefined) return scopes.length === 1 ? scopes[0] : null
  if (typeof product !== 'string' || typeof release !== 'string' || scopes.length > 2) return null
  return scopes.find(scope => scope.product === canonicalProduct(product) && scope.release === release.trim()) ?? null
}
