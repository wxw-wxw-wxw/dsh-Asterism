type KnowledgeRelease = { source_product?: string, source_release?: string }
type KnowledgeDocumentRow = KnowledgeRelease & { id: string, name: string, filename: string, current_version: number, chunk_count: number }
type KnowledgeSourceRow = KnowledgeRelease & { document_id: string, filename: string, version: number, is_current: boolean,
  citation_id: string, chunk: number, section: string | null, page: number | null, extraction: 'text' | 'vision',
  start_line: number, end_line: number, text: string }
type KnowledgeSourceRef = Pick<KnowledgeSourceRow, 'document_id' | 'version' | 'chunk'>
  | { filename: string, start_line: number, end_line: number, version?: number }
type KnowledgePage = { documents: KnowledgeDocumentRow[], next_offset: number | null }
type KnowledgeCandidate = KnowledgeRelease & { document_id: string, filename: string, version: number, chunks: number, best: number[] }
type KnowledgeSearchResult = { matches?: KnowledgeSourceRow[], documents?: KnowledgeCandidate[], vector_status?: string,
  source_scope?: Required<KnowledgeRelease> & { status: 'present' | 'missing' } }
const knowledgePath = '/api/memoryhub/knowledge'
const emptySourceLabel = { product: '', release: '', suggested: false, clearPrevious: false }
const invalidSourceLabel = '请同时填写英文产品标识和数字版本，例如 postgresql 和 17。'
const validSourceLabel = (product: string, release: string) => !product && !release
  || /^[a-z][a-z0-9_-]{0,63}$/i.test(product) && /^[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}$/.test(release)

/** A file name supplies a draft label only when it starts with one recognizable release. */
function suggestKnowledgeRelease(filename: string) {
  const stem = filename.normalize('NFKC').replace(/\.(?:txt|md|pdf)$/i, '').trim()
  const match = /^(postgresql|pg|go|gin)[\s_-]*v?(\d{1,2}(?:\.\d{1,4}){0,2})(?=$|[\s_-])/i.exec(stem)
  if (!match) return undefined
  const product = match[1].toLowerCase().replace(/^pg$/, 'postgresql'), release = match[2]
  if (product !== 'postgresql' && !release.includes('.')) return undefined
  const tail = stem.slice(match[0].length).replace(/[\s_-]+/g, ' ').trim()
  if (/^(?:v?\d|个(?!人)|条|种|次|页|行|天|题|例|点|tips?\b|ways?\b|steps?\b|alpha\b|beta\b|rc(?:\b|\d)|pre(?:view)?\b|nightly\b|dev\b|snapshot\b)/i.test(tail)
    || /(?:\b(?:vs|versus|compare|comparison)\b|(?:和|与|及|到|至)\s*v?\d|比较|对比|差异)/i.test(tail)
    || /(?:^|\s)(?:postgresql|pg|go|gin)\s*v?\d/i.test(tail)) return undefined
  return { ...emptySourceLabel, product, release, suggested: true }
}

const releaseLabel = (source: KnowledgeRelease) => source.source_product && source.source_release
  ? `${source.source_product} ${source.source_release} · ` : ''

function knowledgeLocation(source: KnowledgeSourceRow) {
  const location = source.page ? `第 ${source.page} 页` : `${source.section ? source.section + ' · ' : ''}第 ${source.start_line}–${source.end_line} 行`
  return `${source.filename} · ${releaseLabel(source)}修订 v${source.version} · ${location}`
}

function parseKnowledgeCitation(input: string): KnowledgeSourceRef | undefined {
  const value = input.trim().replace(/^`([^`]+)`$/, '$1').replace(/^`([^`]+)`(?=\s*(?:@v\d+)?\s*[:：第#])/, '$1')
  const identifier = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/v([1-9]\d*)\/c([1-9]\d*)$/i.exec(value)
  if (identifier) {
    const version = Number(identifier[2]), chunk = Number(identifier[3])
    if (Number.isSafeInteger(version) && Number.isSafeInteger(chunk)) return { document_id: identifier[1].toLowerCase(), version, chunk }
    return undefined
  }
  const location = /^([^/\\:\u0000-\u001f]+?\.(?:md|txt))(?:@v([1-9]\d*))?\s*(?:[:：]|第|#(?=L))\s*L?([1-9]\d*)(?:\s*[-–—]\s*L?([1-9]\d*))?\s*行?$/i.exec(value)
  if (!location || Array.from(location[1]).length > 255) return undefined
  const start = Number(location[3]), end = Number(location[4] ?? location[3])
  const version = location[2] ? Number(location[2]) : undefined
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start
    || version !== undefined && !Number.isSafeInteger(version)) return undefined
  return { filename: location[1], start_line: start, end_line: end, version }
}

function knowledgeCitationQuery(source: KnowledgeSourceRef) {
  return new URLSearchParams('document_id' in source
    ? { action: 'source', id: source.document_id, version: String(source.version), chunk: String(source.chunk) }
    : { action: 'source-location', filename: source.filename, start_line: String(source.start_line), end_line: String(source.end_line),
      ...(source.version && { version: String(source.version) }) })
}

function KnowledgeSourcePanel({ source, close, count, move }: { source: KnowledgeSourceRef, close: () => void,
  count?: number, move?: (source: KnowledgeSourceRef) => void }) {
  const query = knowledgeCitationQuery(source)
  const { result, retry } = usePanelRead<KnowledgeSourceRow>(`${knowledgePath}?${query}`, '暂时无法读取出处。')
  const citation = result?.value
  const byLocation = !('document_id' in source)
  const error = byLocation && result?.status === 409 ? '此位置有多个可能的修订或片段。请补充修订号或使用完整出处编号。'
    : byLocation && result?.status === 404 ? '找不到覆盖这些行的片段。请核对文件名与行号，或缩小行号范围。'
      : '此出处暂不可用。'
  return h('section', { 'aria-label': '文档出处', style: detailStyles.section },
    detailButton('返回文档库', { onClick: close, autoFocus: true }),
    !result && h('p', { role: 'status' }, '正在读取出处…'),
    result?.error && h('p', { role: 'alert' }, error, ' ', detailButton('重试出处', { onClick: retry })),
    citation && h(React.Fragment, null, h('h3', { style: { ...detailStyles.title, marginTop: 16 } }, citation.filename),
      h('p', { style: timelineStyles.rowMeta }, releaseLabel(citation), '修订 v' + citation.version + ' · ',
        citation.is_current ? '当前版本' : '历史版本',
        citation.extraction === 'vision' && ' · DeepSeek 读图'),
      citation.section && h('p', { style: { fontWeight: 550, margin: '10px 0 4px' } }, citation.section),
      h('div', { style: { ...detailStyles.actions, justifyContent: 'space-between' } },
        h('strong', { style: { color: 'var(--dsw-alias-state-business-primary,#1c715b)' } }, citation.page ? '第 ' + citation.page + ' 页'
          : citation.start_line === citation.end_line ? '第 ' + citation.start_line + ' 行'
            : '第 ' + citation.start_line + '–' + citation.end_line + ' 行'),
        h('a', { style: { color: 'var(--dsw-alias-state-business-primary,#22654f)', textDecoration: 'underline' },
          href: `${knowledgePath}?${new URLSearchParams({ action: 'original', id: citation.document_id, version: String(citation.version) })}` },
          '下载此版本原文件')),
      h('p', { style: { ...timelineStyles.rowMeta, margin: '6px 0', userSelect: 'all' } }, h('code', null, citation.citation_id)),
      count && move && h('nav', { style: detailStyles.pager, 'aria-label': '原文片段' },
        detailButton('上一片段', { disabled: citation.chunk <= 1, onClick: () => move({ document_id: citation.document_id,
          version: citation.version, chunk: citation.chunk - 1 }) }),
        h('span', { role: 'status' }, '片段 ' + citation.chunk + ' / ' + count),
        detailButton('下一片段', { disabled: citation.chunk >= count, onClick: () => move({ document_id: citation.document_id,
          version: citation.version, chunk: citation.chunk + 1 }) })),
      h('div', { style: { ...detailStyles.text, background: 'var(--dsw-alias-bg-base,#f1f6f3)', borderRadius: 10, padding: 14, marginTop: 14,
        fontSize: 14, lineHeight: 1.75 } }, citation.text)))
}
function knowledgeGlyph(size = 24) {
  return h('svg', { viewBox: '0 0 48 48', width: size, height: size, fill: 'none', 'aria-hidden': true },
    h('path', { d: 'M24 21C18 16 11 15 4 16V36Q14 34 24 40Q34 34 44 36V16Q33 15 24 21V40',
      stroke: 'currentColor', strokeWidth: 2.4, strokeLinejoin: 'round' }),
    h('path', { d: 'M24 1Q25 10 32 10Q25 11 24 18Q23 11 16 10Q23 10 24 1M36 4L37 7L40 8L37 9L36 12L35 9L32 8L35 7Z', fill: 'currentColor' }))
}

// A face-on shadow, without the equatorial disk used by Me. Each particle
// falls along its own spiral, accelerating as it crosses the dark edge.
function ImportVortex({ dragging }: { dragging: boolean }) {
  const canvas = React.useRef(null)
  const dust = React.useMemo(() => {
    const random = starRandom(827)
    return Array.from({ length: 640 }, () => ({
      angle: random() * Math.PI * 2, start: random(), speed: .08 + random() * .115,
      size: .4 + random() ** 3 * 1.3, color: random() > .74 ? '#d1bbff' : '#acd7ff',
    }))
  }, [])
  useStellarFrame(canvas, false, ({ ctx, width, height, seconds }) => {
    const radius = Math.min(224, width * .43, height * .39)
    const reach = Math.max(width, height) * .62
    ctx.save()
    ctx.translate(width / 2, height / 2)
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 1.65)
    halo.addColorStop(0, '#02030a')
    halo.addColorStop(.56, '#02030a')
    halo.addColorStop(.596, '#0b1025')
    halo.addColorStop(.606, dragging ? '#c5f5ff' : '#8fa6e8')
    halo.addColorStop(.615, dragging ? '#619fee99' : '#758bed6b')
    halo.addColorStop(.67, '#787ddd32')
    halo.addColorStop(1, '#6766dd00')
    ctx.fillStyle = halo
    ctx.fillRect(-2 * radius, -2 * radius, 4 * radius, 4 * radius)
    for (const p of dust) {
      const t = (p.start + seconds * p.speed) % 1
      const distance = reach - (reach - radius * .95) * t ** 2
      const phase = p.angle + 1.1 * t + 2.7 * t ** 4
      const tail = (.004 + t ** 5 * .085) * (dragging ? 1.6 : 1)
      ctx.globalAlpha = Math.min(1, t * 5, (1 - t) * 18) * (.25 + p.size * .32)
      ctx.strokeStyle = p.color
      ctx.lineWidth = p.size
      ctx.beginPath()
      ctx.moveTo(Math.cos(phase) * distance, Math.sin(phase) * distance)
      ctx.quadraticCurveTo(Math.cos(phase - tail / 2) * (distance + tail * 27),
        Math.sin(phase - tail / 2) * (distance + tail * 27),
        Math.cos(phase - tail) * (distance + tail * 55), Math.sin(phase - tail) * (distance + tail * 55))
      ctx.stroke()
    }
    ctx.restore()
    return false
  })
  return h('canvas', { ref: canvas, className: 'ak-vortex', 'aria-hidden': true })
}

const knowledgeStyles = `
  .asterism-knowledge {position:relative;isolation:isolate;flex:1;min-height:0;display:flex;flex-direction:column;
    color:#f0f3ff;color-scheme:dark;line-height:1.6;overflow-wrap:anywhere;
    --dsw-alias-bg-base:#101525;--dsw-alias-bg-layer-1:#151a2b;--dsw-alias-bg-layer-2:#202739;
    --dsw-alias-border-l3:#343b51;--dsw-alias-label-primary:#edf1ff;--dsw-alias-label-secondary:#b3bdd7;
    --dsw-alias-state-business-primary:#adcaff;--dsw-alias-button-primary-fill:#c3d6ff;--dsw-alias-label-primary-foreground:#141a29}
  .asterism-knowledge [hidden] {display:none!important}
  .asterism-knowledge :is(button,input) {font:inherit;box-sizing:border-box;min-width:0}
  .asterism-knowledge :is(button:not(:disabled),summary) {cursor:pointer}
  .asterism-knowledge button:not(:disabled):hover {box-shadow:0 0 0 2px #acc9ff42}
  .asterism-knowledge button:disabled {opacity:.52}
  .asterism-knowledge input {width:100%}
  .asterism-knowledge summary {color:#bac7df;font-size:12px}
  .ak-head,.ak-title,.ak-buttons,.ak-controls,.ak-logo {display:flex;align-items:center;gap:8px}
  .ak-head {padding:14px 21px;justify-content:space-between;flex-wrap:wrap;gap:8px}
  .ak-title {font-size:16px;font-weight:600}
  .ak-title svg,.ak-welcome svg {color:#bed3ff}
  .ak-buttons button:not(.aster-ship) {border-radius:9px!important;background:#12192ad9!important;padding:6px 11px!important}
  .ak-buttons button:last-child,.ak-buttons button[aria-expanded=true] {background:#273654!important;color:#dae7ff!important;border-color:#46597c!important}
  .ak-body {flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto}
  .ak-feed {flex:1;min-height:100px;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable both-edges}
  .ak-welcome {display:flex;align-items:center;justify-content:center;flex-direction:column;text-align:center;min-height:100%;gap:10px;padding:12px;box-sizing:border-box}
  .ak-welcome svg {filter:drop-shadow(0 0 16px #94b5ff88);margin-bottom:5px}
  .ak-welcome h2 {margin:0;font-size:26px;letter-spacing:.03em;font-weight:600}
  .ak-welcome p {font-size:14px;color:#aab6d1;margin:0}
  .ak-thread,.ak-dock {width:min(740px,calc(100% - 40px));margin:0 auto}
  .ak-turn {display:flex;flex-direction:column;gap:10px;padding-block:14px}
  .ak-query {align-self:flex-end;background:#263853;border:1px solid #465e83;border-radius:17px 17px 4px 17px;
    padding:10px 16px;font-size:14px;max-width:82%;margin:0 0 8px}
  .ak-logo {color:#bdccef;font-weight:600}
  .ak-response {background:#101627e8;border:1px solid #30394e;border-radius:4px 16px 16px;padding:14px 18px}
  .ak-response p {margin:6px 0}
  .ak-dock {padding:12px 0 20px;flex:none}
  .ak-compose {position:relative;border:1px solid #44506b;border-radius:22px;background:#171e30f2;
    box-shadow:0 10px 40px #0003,inset 0 1px #ffffff08;padding:16px;display:grid;gap:12px}
  .ak-compose:focus-within {border-color:#809ed9}
  .ak-compose label.ak-prompt {font-size:0}
  .ak-compose .ak-prompt input {font-size:15px;line-height:1.6;background:transparent;border:0;
    outline:none!important;padding:0 3px 8px;color:#f5f7ff}
  .ak-prompt input::placeholder {color:#99a6c1}
  .ak-controls {flex-wrap:wrap;gap:5px}
  .ak-controls button {font-size:12px;border-radius:9px!important}
  .ak-controls button[aria-pressed=false] {border-color:transparent!important;background:transparent!important}
  .ak-controls button[aria-pressed=true] {background:#2c4064!important;border-color:#3e567f!important;color:#d8e6ff!important}
  #memoryhub-timeline .ak-controls button.ak-send {margin-left:auto;flex:none;width:34px;height:34px;border-radius:50%!important;border:none;
    background:#bed6ff;color:#132344;font-size:0;display:flex;align-items:center;justify-content:center;padding:0}
  .ak-version {display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .ak-version label {min-width:0}
  .ak-foot {display:flex;align-items:center;justify-content:center;gap:12px;margin-top:10px;color:#9eacc8;font-size:12px}
  .ak-foot button {background:transparent!important;padding:0!important;border:0!important}
  .ak-drawer {overflow:auto;width:min(720px,calc(100% - 32px));box-sizing:border-box;margin:0 auto 14px;padding:16px 20px;
    border:1px solid #34405a;border-radius:16px;background:#111827f7}
  .ak-scene {flex:1;min-height:0;display:flex;flex-direction:column;position:relative;overflow:hidden}
  .ak-scene[data-phase=closing] .ak-body {pointer-events:none}
  .ak-scene .ak-body {transform-origin:50% 50%;transition:transform .58s .22s cubic-bezier(.16,.74,.2,1),opacity .36s .25s}
  .ak-scene:is([data-phase=import],[data-phase=closing]) .ak-body {overflow:hidden}
  .ak-scene[data-phase=import] .ak-body {transform:rotate(117deg) scale(.005);opacity:0;
    transition:transform .74s cubic-bezier(.46,.02,.74,.4),opacity .22s .54s}
  .ak-scene[data-phase=import] .ak-dock {transform:translateY(-22%) rotate(12deg);transition:transform .6s ease-in}
  .ak-scene[data-phase=import] .ak-feed {transform:translateY(8%) rotate(-14deg);transition:transform .6s ease-in}
  .ak-vortex {position:absolute;inset:0;width:100%;height:100%;pointer-events:none;
    mask-image:linear-gradient(transparent,#000 10%,#000 90%,transparent);animation:ak-arrival .76s cubic-bezier(.25,.78,.32,1) both}
  .ak-drawer.ak-import {position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;margin:0;
    padding:14px;width:100%;background:none;border:0;border-radius:0;z-index:1}
  .ak-import form {width:min(344px,100%);text-align:center;margin:auto;animation:ak-reveal .42s .66s both}
  .ak-import h2 {font-size:21px;font-weight:600;letter-spacing:.04em;margin:0 0 12px}
  .ak-import p {margin:7px auto;color:#adbad6;font-size:12px;line-height:1.65}
  .ak-import .ak-file {display:inline-flex;align-items:center;gap:8px;background:#c5d9ff;color:#122343;
    font-size:14px;font-weight:600;padding:8px 19px;border-radius:12px;cursor:pointer;position:relative;overflow:hidden}
  .ak-file:focus-within {outline:2px solid #8fc4ff;outline-offset:4px}
  .ak-file input {position:absolute;inset:0;height:100%;opacity:0;cursor:pointer}
  .ak-file:hover {background:#e5f0ff}
  .ak-import .ak-selected {color:#deebff;font-size:13px;overflow-wrap:anywhere;margin:7px auto}
  .ak-import .ak-info {max-width:300px}
  .ak-queue {max-height:clamp(80px,18vh,172px);overflow:auto;margin:8px 0;text-align:left;
    background:#0b1020db;border:1px solid #394864;border-radius:12px;padding:4px}
  .ak-queue button {display:flex;width:100%;align-items:center;gap:8px;padding:6px 8px;text-align:left;
    border:0;background:transparent;color:#d5e3ff;border-radius:8px;font-size:12px}
  .ak-queue button[aria-pressed=true] {background:#304365;color:white}
  .ak-queue span {flex:1;min-width:0;overflow-wrap:anywhere}
  .ak-queue small {display:block;color:#ffc7ae;font-size:12px}
  .ak-import details {margin:10px auto}
  .ak-import details[open] {background:#0c1020ed;border:1px solid #37425c;padding:10px 16px;border-radius:12px;text-align:left}
  .ak-import summary {color:#c4d5ff}
  .ak-import details[open] label {display:inline-flex!important;flex-direction:column;gap:4px;
    width:calc(50% - 5px);margin-block:2px 8px;vertical-align:top}
  .ak-import details[open] label+label {margin-left:10px}
  .ak-import form:has(details[open]) h2 {font-size:17px;margin-bottom:6px}
  .ak-import form:has(details[open]) :is(p,details) {margin-block:4px}
  .ak-import form:has(details[open]) .ak-submit {margin-top:6px}
  .ak-import .ak-submit {display:flex;justify-content:center;gap:8px;margin-top:12px}
  .ak-submit button {min-width:90px}
  .ak-submit button:not(:disabled)[type=submit] {color:#061324!important;background:#b6d1ff!important}
  .ak-scene[data-drag=true] .ak-file {box-shadow:0 0 26px #7bbaff80;transform:scale(1.05)}
  .ak-scene[data-phase=closing] .ak-vortex {animation:ak-depart .48s .08s ease-in both}
  .ak-scene[data-phase=closing] .ak-import form {animation:ak-fold .25s ease-in both}
  @keyframes ak-arrival {from{opacity:0;transform:scale(.04)}to{opacity:1;transform:scale(1)}}
  @keyframes ak-reveal {from{opacity:0;transform:scale(.75) translateY(10px)}to{opacity:1;transform:none}}
  @keyframes ak-fold {to{opacity:0;transform:scale(.35)}}
  @keyframes ak-depart {0%{transform:none}85%{opacity:1;transform:scale(.028);filter:brightness(3)}100%{opacity:0;transform:scale(.005)}}
  @media (prefers-reduced-motion:reduce) {
    .ak-scene :is(.ak-body,.ak-dock,.ak-feed,.ak-vortex,.ak-import form) {transition:none!important;animation:none!important}
  }
  .ak-note {margin:0 auto 6px;color:#dce8ff;width:min(720px,calc(100% - 32px))}
  .ak-note[role=alert] {color:#ffc7ae}
  @container feed (max-width:580px) {
    .ak-head {padding:12px}
    .ak-title {font-size:14px}
    .ak-buttons {gap:5px;flex-wrap:wrap}
    .ak-buttons .aster-ship span {display:none}
    .ak-buttons button {font-size:12px!important;padding:5px 8px!important}
    .ak-welcome h2 {font-size:19px}
    .ak-welcome p {font-size:12px}
    .ak-welcome svg {width:40px;height:40px;margin:0}
    .ak-thread,.ak-dock {width:calc(100% - 22px)}
    .ak-compose {padding:11px;gap:7px;border-radius:16px}
    .ak-controls button:not(.ak-send) {padding:5px 6px!important}
    .ak-controls {gap:2px}
    .ak-dock {padding-bottom:10px}
    .ak-response,.ak-drawer {padding:10px}
  }
`

type AnswerCitation = Pick<KnowledgeSourceRow, 'document_id' | 'version' | 'chunk' | 'filename' | 'page' | 'start_line' | 'end_line'>
  & { id: number, chunks: number }
type KnowledgeAnswer = { question: string, scope: string, query: string, grounded: string, background: string,
  suggestion: string, citations: AnswerCitation[], index?: string, missing: boolean, evidence_count: number }

function KnowledgeLibrary({ homeButton, enableAnswers = false }: { homeButton?: ReturnType<typeof h>, enableAnswers?: boolean } = {}) {
  const [qa, setQA] = React.useState(enableAnswers)
  const [answers, setAnswers] = React.useState([] as KnowledgeAnswer[])
  const [waiting, setWaiting] = React.useState('')
  const asking = React.useRef(null as AbortController | null)
  const [offset, setOffset] = React.useState(0)
  type Upload = { file: File, label: typeof emptySourceLabel, failure?: string }
  const [uploads, setUploads] = React.useState([] as Upload[])
  const [active, setActive] = React.useState(0)
  const [progress, setProgress] = React.useState(0)
  const file = uploads[active]?.file
  const sourceLabel = uploads[active]?.label ?? emptySourceLabel
  function setSourceLabel(label: typeof emptySourceLabel) {
    setUploads(uploads.map((item, index) => index === active ? { ...item, label } : item))
  }
  const [replacement, setReplacement] = React.useState(null as KnowledgeDocumentRow | null)
  const [deleting, setDeleting] = React.useState(null as KnowledgeDocumentRow | null)
  const [source, setSource] = React.useState(null as KnowledgeSourceRef | null)
  const [citation, setCitation] = React.useState('')
  const [term, setTerm] = React.useState('')
  const [filterProduct, setFilterProduct] = React.useState('')
  const [filterRelease, setFilterRelease] = React.useState('')
  const [search, setSearch] = React.useState('')
  const defaultMode = 'ranked-documents'
  const [mode, setMode] = React.useState(defaultMode)
  const [readingCount, setReadingCount] = React.useState(undefined as number | undefined)
  const [drawer, setDrawer] = React.useState('')
  const importOpen = drawer === 'import', citationOpen = drawer === 'citation'
  const closing = drawer === 'closing'
  const [dragging, setDragging] = React.useState(false)
  const importToggle = React.useRef(null)
  React.useLayoutEffect(() => {
    if (!closing) return
    const timer = setTimeout(() => {
      setDrawer('')
      setUploads([]); setActive(0)
      setReplacement(null)
      if (input.current) input.current.value = ''
      importToggle.current?.focus({ preventScroll: true })
    }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 560)
    return () => clearTimeout(timer)
  }, [closing])
  const [versions, setVersions] = React.useState(false)
  const [history, setHistory] = React.useState([] as { query: string, mode: string, value: KnowledgeSearchResult }[])
  const stream = React.useRef(null)
  const prompt = React.useRef(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const pending = React.useRef(false)
  // Do not start the next upload after the panel has been unmounted.
  const mounted = React.useRef(true)
  React.useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; asking.current?.abort(); asking.current = null }
  }, [])
  const input = React.useRef(null as HTMLInputElement | null)
  const releaseDetails = React.useRef(null as HTMLDetailsElement | null)
  const catalog = usePanelRead<KnowledgePage>(`${knowledgePath}?offset=${offset}`, '暂时无法读取文档列表。')
  const vector = usePanelRead<{ status: 'disabled' | 'indexing' | 'ready' | 'unavailable'; indexed_chunks?: number; current_chunks?: number }>(
    `${knowledgePath}?action=vector-status`, '暂时无法读取向量索引状态。')
  const vectorStatus = vector.result?.value
  const searchedByRelease = new URLSearchParams(search).has('source_release')
  const hits = usePanelRead<KnowledgeSearchResult>(search
    ? `${knowledgePath}?action=${mode}&${search}` : '', '暂时无法检索文档。')
  React.useLayoutEffect(() => {
    const feed = stream.current
    const last = feed?.querySelector('.ak-turn:last-child')
    if (last) feed.scrollTop += last.getBoundingClientRect().top - feed.getBoundingClientRect().top
  }, [search, mode, hits.result, source, drawer, qa, answers, waiting])
  const page = catalog.result?.value

  function selectReplacement(document: KnowledgeDocumentRow | null) {
    setDragging(false)
    if (!document && importOpen) {
      setDrawer('closing')
      return
    }
    if (releaseDetails.current) releaseDetails.current.open = false
    setDrawer(document ? 'import' : '')
    setReplacement(document)
    setUploads([]); setActive(0)
    if (input.current) input.current.value = ''
  }

  function selectFiles(files: File[]) {
    if (pending.current || !files.length) return
    if (input.current) input.current.value = ''
    setNotice('')
    if (replacement && files.length !== 1) {
      setError('替换文档时只能选择一个文件。')
      return
    }
    const next: Upload[] = [], rejected: string[] = []
    for (const file of files) {
      if (!/\.(pdf|md|txt)$/i.test(file.name)) rejected.push(file.name + '（格式不支持）')
      else if (file.size > 16 * 1024 * 1024) rejected.push(file.name + '（超过 16 MiB）')
      else next.push({ file, label: suggestKnowledgeRelease(file.name) ?? emptySourceLabel })
    }
    setError(rejected.length ? '已跳过 ' + rejected.length + ' 份文件，' + rejected.slice(0, 2).join('、')
      + (rejected.length > 2 ? ' 等。' : '。') : '')
    setUploads(next); setActive(0)
    if (releaseDetails.current) releaseDetails.current.open = Boolean(next.length === 1 &&
      (next[0].label.suggested || replacement?.source_release))
  }

  // DSH activates its attachment overlay on document dragenter and clears it
  // on drop. Keep both halves local so a Knowledge drop cannot strand it.
  function handleFileDrag(event) {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    const allowed = importOpen && !busy && !pending.current
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
    if (event.type !== 'drop') { setDragging(allowed); return }
    setDragging(false)
    if (allowed) selectFiles(Array.from(event.dataTransfer.files))
  }

  function editSourceLabel(field: 'product' | 'release', value: string) {
    const label = { ...sourceLabel, [field]: value, suggested: false }
    const clearPrevious = Boolean(replacement?.source_release && !label.product.trim() && !label.release.trim())
    setSourceLabel({ ...label, clearPrevious })
  }

  function stopAnswer() {
    const running = asking.current
    asking.current = null
    running?.abort()
    setWaiting('')
    setBusy(false)
  }

  async function askQuestion() {
    const question = term.trim(), product = filterProduct.trim(), release = filterRelease.trim()
    if (!question || busy || asking.current) return
    if (!validSourceLabel(product, release)) { setError(invalidSourceLabel); return }
    const scope = product + '/' + release
    // Carry only recent user questions and search terms, never old source IDs
    // or a past model answer that could be mistaken for a current source.
    const turns = answers.at(-1)?.scope === scope ? answers : []
    const previous = turns.slice(-3).map(turn => (turn.question + ' · ' + turn.query).slice(0, 2200))
    const controller = new AbortController()
    asking.current = controller
    setError(''); setNotice(''); setVersions(false); setWaiting(question); setBusy(true)
    try {
      const response = await fetch(knowledgePath + '-answer', {
        method: 'POST', signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, previous, ...(product && { product, release }) }),
      })
      const data = await response.json().catch(() => null)
      if (asking.current !== controller) return
      if (!response.ok || !data?.citations) {
        const hint = {
          'model-unavailable': '暂时无法调用 DSH 默认模型，请检查模型设置和登录状态，或切换到仅检索。',
          'invalid-reply': '回答未完整生成或引用无法核对，请重新提问。',
          'retrieval-unavailable': '文档检索服务暂不可用，请稍后重试。',
          'source-changed': '作答期间文档已替换或删除，请重新提问。',
          'scope-limit': '一次最多对比两个资料版本，请缩小范围。',
        }
        setError(hint[data?.state] ?? '问答服务暂不可用。请检查 DSH 的模型和连接，或切换到仅检索。')
        return
      }
      setAnswers([...turns, { ...data, question, scope }])
      setTerm('')
    } catch {
      if (asking.current === controller) setError('问答连接中断，问题已保留。')
    } finally {
      if (asking.current === controller) {
        asking.current = null
        setWaiting(''); setBusy(false)
      }
    }
  }

  function renderAnswer(turn: KnowledgeAnswer, key: number) {
    const open = (citation: AnswerCitation) => {
      setReadingCount(citation.chunks)
      setSource({ document_id: citation.document_id, version: citation.version, chunk: citation.chunk })
    }
    return h('article', { key, className: 'ak-turn' },
      h('p', { className: 'ak-query' }, turn.question),
      h('div', { className: 'ak-logo' }, knowledgeGlyph(21), 'Knowledge · 文档问答'),
      h('section', { className: 'ak-response', style: { whiteSpace: 'pre-wrap' } },
        h('p', { style: timelineStyles.rowMeta }, '检索词 · ' + turn.query),
        turn.index && h('p', null, turn.index === 'indexing' ? '向量索引仍在建立，本轮使用关键词。' : '向量检索暂不可用，本轮使用关键词。'),
        turn.missing && h('p', null, '未找到指定版本的资料。'),
        turn.grounded && h('p', null, turn.grounded.split(/(\[\d+\])/g).map((text, index) => {
          const citation = index % 2 ? turn.citations.find(item => item.id === Number(text.slice(1, -1))) : undefined
          return citation ? detailButton(text, { key: index, title: citation.filename, disabled: busy,
            onClick: () => open(citation) }) : text
        })),
        turn.citations.map(item => detailButton('[' + item.id + '] ' + item.filename + ' · v' + item.version
          + (item.page ? ' · 第 ' + item.page + ' 页' : ' · 第 ' + item.start_line + '–' + item.end_line + ' 行'),
          { key: item.id, disabled: busy, onClick: () => open(item) })),
        turn.background && h(React.Fragment, null,
          !turn.evidence_count && !turn.index && !turn.missing && h('p', null, '未找到匹配的文档片段。'),
          h('strong', { style: { display: 'block', marginTop: 12, color: '#ffcd92' } }, '以下为模型知识，未经当前文档验证'),
          h('p', null, turn.background)),
        turn.suggestion && h('p', { style: timelineStyles.rowMeta }, '查找建议 · ' + turn.suggestion)))
  }

  function submitSearch() {
    const q = term.trim(), product = filterProduct.trim(), release = filterRelease.trim()
    if (!q) return
    if (!validSourceLabel(product, release)) { setError(invalidSourceLabel); return }
    const query = new URLSearchParams({ q, ...(product && { source_product: product, source_release: release }) }).toString()
    setError(''); vector.retry()
    // Keep finished turns only for this mounted view. Reopening a source uses its exact revision.
    if (query !== search && search && hits.result?.value) {
      setHistory([...history, { query: search, value: hits.result.value, mode }])
    }
    if (query === search) hits.retry(); else setSearch(query)
    setTerm(''); setVersions(false); setNotice('')
    prompt.current?.focus()
  }

  async function writeOne(document?: KnowledgeDocumentRow, item?: Upload) {
    const file = item?.file, label = item?.label ?? emptySourceLabel
    const product = label.product.trim(), release = label.release.trim()
    const target = document ?? replacement
    const query = new URLSearchParams(target ? { id: target.id, version: String(target.current_version) } : {})
    if (!document) query.set('filename', file!.name)
    if (!document && product) {
      query.set('source_product', product)
      query.set('source_release', release)
    }
    if (!document && label.clearPrevious) query.set('clear_source_label', 'true')
    const response = await fetch(`${document ? knowledgePath : knowledgePath + '-upload'}?${query}`, {
      method: document ? 'DELETE' : 'POST', credentials: 'same-origin',
      cache: 'no-store', ...(document ? {} : { body: file, signal: AbortSignal.timeout(125_000), headers: { 'Content-Type': 'application/octet-stream' } }) })
    if (!response.ok) {
      const failure = await response.json().catch(() => null)
      const messages = { 409: '同名文件已存在或版本已变化。请刷新后从文档列表选择替换。', 413: '文件或提取文本超过 16 MiB。',
        415: '请选择 PDF 或 UTF-8 的 TXT、Markdown 文件。', 422: '请检查文件编码或正文内容。',
        'invalid-source-release': '请同时填写产品标识和资料版本。',
        'invalid-pdf': 'PDF 无法打开。请检查文件完整性，并移除打开密码后再试。', 'pdf-page-limit': '单个 PDF 最多支持 300 页。',
        'pdf-vision-page-limit': '一次最多识别 12 个扫描页。请拆分 PDF 后导入。',
        'pdf-vision-image-limit': '扫描页图片超过 2 MiB。请缩小该页后再试。',
        'pdf-vision-key-required': '扫描页需要 DeepSeek API Key。请填写本地 Knowledge 配置后重试。',
        'pdf-vision-failed': 'DeepSeek 未返回完整识别结果。请检查配置，或拆分 PDF 后重试。' }
      throw new Error(messages[failure?.state] ?? messages[response.status] ?? '操作未确认，请刷新文档列表。')
    }
  }

  async function write(document?: KnowledgeDocumentRow) {
    if (pending.current || (!document && !uploads.length)) return
    if (!document) {
      const invalid = uploads.findIndex(({ label }) => !validSourceLabel(label.product.trim(), label.release.trim()))
      if (invalid >= 0) {
        setActive(invalid)
        if (releaseDetails.current) releaseDetails.current.open = true
        setError(uploads[invalid].file.name + ' · ' + invalidSourceLabel)
        return
      }
    }
    pending.current = true
    setBusy(true); setNotice(''); setError('')
    try {
      if (document) {
        await writeOne(document)
        setNotice('文档及其所有版本已删除。')
      } else {
        // One file per existing bridge request. Never replay successful files
        // on partial failure, especially PDFs whose scanned pages may be billed.
        const failed: Upload[] = []
        for (const [index, item] of uploads.entries()) {
          if (!mounted.current) return
          setProgress(index + 1)
          try { await writeOne(undefined, item) }
          catch (error) {
            const failure = error instanceof Error && error.name === 'Error' ? error.message
              : '未确认导入结果，请先到文档管理核对。'
            failed.push({ ...item, failure })
          }
        }
        if (!mounted.current) return
        if (failed.length) {
          setUploads(failed); setActive(0)
          setError(uploads.length === 1 ? failed[0].failure! :
            '已导入 ' + (uploads.length - failed.length) + ' 份，剩余 ' + failed.length + ' 份未成功，仅保留未成功的文件。')
        } else {
          setNotice(replacement ? '已保存文档版本。' : '已导入 ' + uploads.length + ' 份文档。')
        }
        if (failed.length === uploads.length) return
        if (failed.length) {
          refreshDocuments()
          return
        }
      }
      refreshDocuments()
      setDeleting(null); selectReplacement(null)
    } catch (failure) { setError(failure.message) }
    finally { pending.current = false; setProgress(0); setBusy(false) }
  }

  function refreshDocuments() {
    setHistory([]); setAnswers([]); setOffset(0); catalog.retry(); hits.retry(); vector.retry()
  }

  const openDocument = (doc: KnowledgeCandidate, chunk: number) => {
    setReadingCount(doc.chunks)
    setSource({ document_id: doc.document_id, version: doc.version, chunk })
  }
  const modeButton = (id: string, label: string, disabled = false) => detailButton(label, {
    disabled, 'aria-pressed': mode === id,
    title: mode === id ? '再次点击恢复双层检索' : '仅用' + label + '查找片段',
    onClick: () => { setMode(mode === id ? defaultMode : id); vector.retry() },
    style: { ...timelineStyles.control, cursor: disabled ? 'default' : 'pointer', fontSize: 12, padding: '5px 9px',
      borderColor: mode === id ? 'var(--dsw-alias-button-primary-fill,#174f43)' : 'var(--dsw-alias-border-l3,#d7e2dd)', background: mode === id ? 'var(--dsw-alias-button-primary-fill,#174f43)' : 'var(--dsw-alias-bg-layer-2,#fff)',
      color: mode === id ? 'var(--dsw-alias-label-primary-foreground,#fff)' : disabled ? 'var(--dsw-alias-label-tertiary,#869d93)' : 'var(--dsw-alias-label-secondary,#36584e)' },
  })
  const modeLabel = (method: string) => method === defaultMode ? '双层检索' : method === 'search' ? '关键词检索' : '向量检索'
  function reply(query: string, method: string, result?: { value?: KnowledgeSearchResult, error?: string }) {
    const resultScope = result?.value?.source_scope, ranked = result?.value?.documents
    return h('article', { className: 'ak-turn' },
      h('p', { className: 'ak-query' }, new URLSearchParams(query).get('q')),
      h('div', { className: 'ak-logo' }, knowledgeGlyph(21), 'Knowledge · ', modeLabel(method)),
      h('section', { 'aria-label': '文档搜索结果', className: 'ak-response' },
        !result && h('p', { role: 'status' }, '正在检索…'), result?.error && h('p', { role: 'alert' }, result.error),
        resultScope && h('p', { style: timelineStyles.rowMeta }, `资料范围 ${resultScope.source_product} ${resultScope.source_release}`),
        ranked && h('div', { style: detailStyles.pager },
          h('strong', null, '候选文档 · ' + ranked.length),
          h('span', { style: timelineStyles.rowMeta }, result?.value?.vector_status === 'ready'
            ? '关键词 + 向量' : '关键词检索')),
        ranked && h('ol', { style: detailStyles.records }, ranked.map((row, index) => h('li', {
          key: row.document_id, style: { display: 'flex', gap: 12, borderBottom: '1px solid var(--dsw-alias-border-l3,#e4ede8)', padding: '14px 0' },
        }, h('span', { style: { color: 'var(--dsw-alias-label-secondary,#468070)', fontSize: 17, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, '0' + (index + 1)),
        h('div', { style: { minWidth: 0 } }, h('strong', { style: { fontSize: 14 } }, row.filename),
          h('div', { style: { ...timelineStyles.rowMeta, margin: '2px 0 8px' } },
            releaseLabel(row) + '修订 v' + row.version + ' · ' + row.chunks + ' 个片段'),
          h('div', { style: detailStyles.actions }, row.best.map(chunk => detailButton('查看片段 ' + chunk, {
            key: chunk, onClick: () => openDocument(row, chunk),
          }))))))),
        (ranked?.length === 0 || result?.value?.matches?.length === 0) && h('p', null, resultScope?.status === 'missing'
          ? '文档库中没有标记为此版本的当前资料。' : '没有匹配的文档片段。'),
        h('ul', { style: detailStyles.records }, result?.value?.matches?.map(row => h('li', {
          key: `${row.document_id}:${row.version}:${row.chunk}`, style: detailStyles.record,
        }, h('strong', null, knowledgeLocation(row)), h('p', { style: detailStyles.text }, row.text),
        detailButton('查看出处', { onClick: () => setSource(row) }))))))
  }

  function showDrawer(name: string) {
    setError(''); setNotice(''); setDeleting(null); setDragging(false)
    setDrawer(name === drawer ? '' : name)
  }
  return h('div', { className: 'asterism-knowledge',
    onDragEnter: handleFileDrag, onDragOver: handleFileDrag, onDrop: handleFileDrag,
    onDragLeave: event => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false) },
    onKeyDown: event => {
      if (event.key === 'Escape' && (importOpen || closing)) {
        event.stopPropagation()
        if (!busy && !closing) { setError(''); selectReplacement(null) }
      }
    } },
    h('style', null, knowledgeStyles),
    h('header', { className: 'ak-head' },
      h('div', { className: 'ak-title' }, knowledgeGlyph(), 'Knowledge'),
      source ? homeButton : h('div', { className: 'ak-buttons' }, homeButton,
        detailButton('文档管理', { disabled: busy, 'aria-expanded': drawer === 'documents', onClick: () => showDrawer('documents') }),
        detailButton('按引用打开', { disabled: busy, 'aria-expanded': citationOpen, onClick: () => showDrawer('citation') }),
        detailButton(importOpen ? '收起导入' : '＋ 导入文档', { ref: importToggle, 'aria-expanded': importOpen, disabled: busy || closing,
          onClick: () => {
            setError(''); setNotice('')
            selectReplacement(null)
            if (!importOpen) showDrawer('import')
          } }))),
    notice && h('p', { className: 'ak-note', role: 'status' }, notice),
    error && h('p', { className: 'ak-note', role: 'alert' }, error),
    h('div', { className: 'ak-scene', 'data-phase': drawer, 'data-drag': dragging },
    (importOpen || closing) && h(ImportVortex, { dragging }),
    h('div', { className: importOpen || closing ? 'ak-drawer ak-import' : 'ak-drawer', hidden: !source && !drawer,
      inert: closing || undefined },
      source && h(KnowledgeSourcePanel, { source, count: readingCount, move: setSource,
        close: () => { setSource(null); setReadingCount(undefined); setDrawer('') } }),
      h('form', { hidden: Boolean(source) || !(importOpen || closing), onSubmit: event => {
        event.preventDefault()
        if (!closing) void write()
      } },
        h('h2', null, replacement ? `替换 ${replacement.name}` : '导入文档'),
        h('label', { className: 'ak-file' },
          h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
            h('path', { d: 'M12 16V3M7 8l5-5 5 5M4 15v5h16v-5' })),
          file ? '重新选择' : '选择文件',
          h('input', { type: 'file', ref: input, multiple: !replacement, accept: '.txt,.md,.pdf', disabled: busy,
            onChange: event => selectFiles(Array.from(event.target.files ?? [])) })),
        h('p', { className: 'ak-selected', role: 'status' }, dragging ? '松开以选择文件'
          : uploads.length > 1 ? '已选择 ' + uploads.length + ' 份 · 点击文件可核对资料版本'
          : file?.name ?? (replacement ? '或拖入一份替换文件' : '支持多选，也可将文件拖到这里')),
        (uploads.length > 1 || uploads[0]?.failure) && h('div', { className: 'ak-queue', 'aria-label': '待导入文件' },
          uploads.map(({ file, label, failure }, index) => h('button', {
            key: index, type: 'button', disabled: busy, 'aria-pressed': active === index,
            onClick: () => { setActive(index); if (releaseDetails.current) releaseDetails.current.open = true },
          }, h('span', null, file.name, failure && !busy && h('small', null, failure)),
          busy ? (index + 1 === progress ? '导入中' : index < progress ? '已处理' : '等待')
            : label.product + ' ' + label.release))),
        h('p', { className: 'ak-info' }, 'PDF、UTF-8 TXT 或 Markdown，每份最大 16 MiB。', h('br'),
          'PDF 中无法提取文字的页面会以图片发送给 DeepSeek。'),
        h('details', { ref: releaseDetails }, h('summary', null, '资料版本（可选）'),
          sourceLabel.suggested && h('p', { role: 'status', style: timelineStyles.rowMeta }, '已从文件名填写，请核对后保存。'),
          file && !sourceLabel.product && !sourceLabel.release && h('p', { style: timelineStyles.rowMeta }, '资料没有明确版本时可以留空。'),
          sourceLabel.clearPrevious && h('p', { role: 'status', style: timelineStyles.rowMeta }, '保存后，新修订将移除原标签。'),
          h('label', { style: detailStyles.field }, '资料产品', h('input', { type: 'text', value: sourceLabel.product,
            placeholder: 'postgresql', maxLength: 64, disabled: busy || !file,
            onChange: event => editSourceLabel('product', event.target.value), style: timelineStyles.control })),
          h('label', { style: detailStyles.field }, '资料版本', h('input', { type: 'text', value: sourceLabel.release,
            placeholder: '17', maxLength: 20, disabled: busy || !file,
            onChange: event => editSourceLabel('release', event.target.value), style: timelineStyles.control })),
          (sourceLabel.product || sourceLabel.release) && detailButton('清空资料版本', { disabled: busy,
            onClick: () => setSourceLabel({ ...emptySourceLabel, clearPrevious: Boolean(replacement?.source_release) }) }),
          file && replacement?.source_product && replacement.source_release && !sourceLabel.product && !sourceLabel.release
            && h('div', { style: detailStyles.actions }, detailButton('沿用原标签', { disabled: busy, onClick: () => setSourceLabel({
              ...emptySourceLabel, product: replacement.source_product!, release: replacement.source_release!,
            }) }), !sourceLabel.clearPrevious && detailButton('移除原标签', { disabled: busy,
              onClick: () => setSourceLabel({ ...emptySourceLabel, clearPrevious: true }) }))),
        busy && !deleting && h('p', { role: 'status' },
          '正在导入 ' + progress + '/' + uploads.length + ' · ' + (uploads[progress - 1]?.file.name ?? '') + '。PDF 读图可能需要一点时间。'),
        h('div', { className: 'ak-submit' }, detailButton(replacement ? '保存新版本' : '导入', { type: 'submit', disabled: busy || !file }),
          replacement && detailButton('取消替换', { disabled: busy, onClick: () => selectReplacement(null) }))),
      h('form', { hidden: Boolean(source) || !citationOpen, style: detailStyles.section, onSubmit: event => {
        event.preventDefault()
        const reference = parseKnowledgeCitation(citation)
        if (!reference) { setError('请填写完整出处编号或文件名和行号。'); return }
        setError(''); setSource(reference)
      } }, h('label', { style: detailStyles.field }, '出处编号或文件位置',
        h('input', { type: 'text', value: citation, maxLength: 600, placeholder: 'guide.md:120–126',
          onChange: event => setCitation(event.target.value), style: timelineStyles.control })),
      detailButton('打开出处', { type: 'submit', disabled: !citation.trim() })),
      h('section', { hidden: Boolean(source) || drawer !== 'documents', 'aria-label': '已导入文档', style: detailStyles.section },
        h('h3', { style: detailStyles.heading }, '已导入文档'),
        !catalog.result && h('p', { role: 'status' }, '正在读取文档列表…'),
        catalog.result?.error && h('p', { role: 'alert' }, catalog.result.error, ' ', detailButton('重试', { onClick: catalog.retry })),
        page?.documents.length === 0 && h('p', null, '此页暂无文档。'),
        h('ul', { style: detailStyles.records }, page?.documents.map(row => h('li', { key: row.id, style: detailStyles.record },
          h('strong', null, row.name), h('p', { style: timelineStyles.rowMeta }, `${releaseLabel(row)}修订 v${row.current_version} · ${row.chunk_count} 个片段`),
          h('div', { style: detailStyles.actions },
            detailButton('替换文档', { disabled: busy, onClick: () => { selectReplacement(row); if (input.current) requestAnimationFrame(() => input.current?.focus()) } }),
            detailButton('删除文档', { disabled: busy, onClick: () => setDeleting(row) })),
          deleting?.id === row.id && h('div', { style: detailStyles.actions }, '永久删除全部版本及出处？',
            detailButton('取消', { disabled: busy, onClick: () => setDeleting(null) }),
            detailButton('确认删除文档', { disabled: busy, onClick: () => void write(deleting) }))))),
        page && (offset > 0 || page.next_offset !== null) && h('nav', { 'aria-label': '文档分页', style: detailStyles.pager },
          detailButton('上一页', { disabled: offset === 0, onClick: () => setOffset(offset - 20) }),
          detailButton('下一页', { disabled: page.next_offset === null, onClick: () => setOffset(page.next_offset) })))),
    h('div', { className: 'ak-body', hidden: Boolean(source || drawer && !importOpen && !closing),
      inert: importOpen || undefined },
      h('div', { className: 'ak-feed', ref: stream, role: 'log', 'aria-label': qa ? '本次文档问答' : '本次文档检索' },
        qa && (answers.length || waiting) ? h('div', { className: 'ak-thread' }, answers.map(renderAnswer),
          waiting && h('article', { className: 'ak-turn' }, h('p', { className: 'ak-query' }, waiting),
            h('p', { role: 'status' }, '正在检索文档并生成回答…')))
        : qa || !search ? h('div', { className: 'ak-welcome' }, knowledgeGlyph(56),
          h('h2', null, qa ? '想从文档里了解什么？' : '想从文档里查找什么？'),
          h('p', null, qa ? '回答附带可打开的出处，文档以外的知识会单独标注。'
            : page?.documents.length === 0 ? '先导入 PDF、Markdown 或 TXT 文档。' : '输入问题或关键词，查看相关文档和原文出处。'))
          : h('div', { className: 'ak-thread' },
            history.map((turn, i) => h(React.Fragment, { key: i }, reply(turn.query, turn.mode, { value: turn.value }))),
            reply(search, mode, hits.result))),
      h('div', { className: 'ak-dock' },
        h('form', { className: 'ak-compose', onSubmit: event => {
          event.preventDefault()
          if (qa) void askQuestion()
          else submitSearch()
        } },
          h('label', { className: 'ak-prompt' }, qa ? '文档提问' : '检索文档',
            h('input', { type: 'search', ref: prompt, value: term, maxLength: qa ? 2000 : 200, disabled: !!waiting,
              placeholder: qa ? answers.length ? '继续追问…' : '向 Knowledge 提问…' : '提问或搜索文档…',
              onChange: event => setTerm(event.target.value) })),
          h('div', { className: 'ak-version', hidden: !versions },
            h('label', { style: detailStyles.field }, '限定产品', h('input', { type: 'text', value: filterProduct, maxLength: 64,
              onChange: event => setFilterProduct(event.target.value), style: timelineStyles.control })),
            h('label', { style: detailStyles.field }, '限定版本', h('input', { type: 'text', value: filterRelease, maxLength: 20,
              onChange: event => setFilterRelease(event.target.value), style: timelineStyles.control }))),
          h('div', { className: 'ak-controls', role: 'group', 'aria-label': '检索模式' },
            enableAnswers && detailButton(qa ? '仅检索' : '文档问答', {
              disabled: !!waiting, title: qa ? '切换到本地检索，不调用问答模型' : '使用 DSH 默认模型回答',
              onClick: () => { setQA(!qa); setTerm(''); setError(''); setNotice('') } }),
            !qa && modeButton('search', '关键词'),
            // Keep the active toggle usable even if the index goes offline.
            !qa && (mode === 'vector-search' || vectorStatus && vectorStatus.status !== 'disabled') && modeButton('vector-search', '向量',
              mode !== 'vector-search' && vectorStatus?.status !== 'ready' && !(searchedByRelease && vectorStatus?.status === 'indexing')),
            detailButton(filterRelease || filterProduct ? '版本 •' : '版本', { title: '按资料版本筛选', 'aria-expanded': versions,
              disabled: !!waiting, onClick: () => setVersions(!versions) }),
            waiting ? detailButton('停止生成', { onClick: stopAnswer }) :
            h('button', { className: 'ak-send', type: 'submit', 'aria-label': qa ? '发送问题' : '搜索文档', title: qa ? '发送问题' : '搜索文档',
              disabled: !term.trim() || !qa && Boolean(search && !hits.result) },
              h('svg', { width: 19, height: 19, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
                h('path', { d: 'M12 20V4m-7 7 7-7 7 7', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }))))),
        h('div', { className: 'ak-foot' },
          h('span', null, qa ? '问答 · 问题和相关片段会发送到 DSH 默认模型' : modeLabel(mode) + (vectorStatus?.status === 'ready' ? ' · 索引就绪' : '')),
          qa && answers.length > 0 && detailButton('清空问答', { disabled: !!waiting, onClick: () => {
            setAnswers([]); setTerm(''); setFilterProduct(''); setFilterRelease(''); setError('')
          } }),
          !qa && search && detailButton('清除搜索', { onClick: () => {
            setHistory([]); setSearch(''); setMode(defaultMode); setTerm(''); setFilterProduct(''); setFilterRelease(''); setError('')
          } })),
      vectorStatus?.status === 'indexing' && h('p', { role: 'status' }, '正在建立向量索引。',
        vectorStatus.current_chunks !== undefined && ` ${vectorStatus.indexed_chunks}/${vectorStatus.current_chunks} 个片段`,
        detailButton('刷新索引状态', { onClick: vector.retry })),
      vectorStatus?.status === 'unavailable' && h('p', { role: 'status' }, '向量索引暂不可用。')))))
}
