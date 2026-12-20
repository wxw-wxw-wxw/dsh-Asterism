import type { Context } from '@deepseek-ai/cordis'

// These two bindings belong to the DSH browser module factory, not Node's loader.
declare const require: (name: string) => any
declare const module: { exports: unknown }
declare const managementOnly: boolean
const React = require('react')
const h = React.createElement
const timelinePath = '/api/memoryhub/timeline'
const serviceMessages = new Map([
  ['timeout', '连接本地服务超时。'],
  ['invalid-response', '本地服务返回了无法识别的响应。'],
  ['starting', '正在启动本地记忆服务…'],
  ['runtime-unavailable', '找不到 Asterism 的 Python 运行环境。'],
  ['startup-failed', '本地记忆服务启动失败。请重试，若仍失败请检查依赖和数据库配置。'],
  ['startup-timeout', '本地记忆服务启动超时。点击重试连接可重新启动。'],
  ['stopped', '本地记忆服务已退出。点击重试连接可重新启动。'],
])
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false })
const eventTypes = new Map([
  ['debug', '排查'], ['work', '任务'], ['architecture', '架构'], ['chat', '闲聊'], ['refactor', '重构'], ['other', '其他'],
])

type TimelineFilterDraft = { term: string, channel: string, start: string, end: string }
type TimelineQuery = {
  status: string, order: string, offsets: number[],
  term?: string, channel?: string, fromTime?: string, untilTime?: string, libraryId?: string,
  eventType?: string, retained?: string,
}
type TimelineLibrary = { id: string, name: string, kind: 'chat' | 'project' | 'custom' }
type TimelineRow = {
  id: string, title: string, event_type: string, status: string, phase: string, retained: boolean,
  occurred_start_at: string | null, occurred_end_at: string | null, created_at: string,
}
type TimelinePage = { project_name: string, events: TimelineRow[], next_offset: number | null,
  activity?: Record<string, GraphActivity> }
const emptyFilters: TimelineFilterDraft = { term: '', channel: 'all', start: '', end: '' }

/** Add calendar days in the browser's local zone so a selected end day is fully included. */
function timelineBoundary(input: string, days: number) {
  if (!input) return undefined
  const [year, month, day] = input.split('-').map(Number)
  const boundary = new Date(0)
  boundary.setHours(0, 0, 0, 0)
  boundary.setFullYear(year, month - 1, day + days)
  return boundary.toISOString()
}

function TimelineEvent({ event, open }: { event: TimelineRow, open: (id: string) => void }) {
  const start = event.occurred_start_at ?? event.created_at
  const end = event.occurred_end_at
  const startLabel = timeFormat.format(new Date(start))
  const endLabel = end ? timeFormat.format(new Date(end)) : null
  return h('li', { style: { ...timelineStyles.item, position: 'relative', paddingLeft: 24 } },
    h('i', { 'aria-hidden': true, style: { position: 'absolute', top: 21, left: 3, background: graphColor(event.event_type),
      width: 9, height: 9, borderRadius: '50%', boxShadow: '0 0 0 4px var(--dsw-alias-bg-layer-2,#f7fafc), 0 0 0 5px var(--dsw-alias-border-l3,#dfe6ee)' } }),
    h('div', { style: { ...timelineStyles.rowMeta, fontVariantNumeric: 'tabular-nums' } },
      h('time', { dateTime: start }, startLabel),
      endLabel && endLabel !== startLabel && h(React.Fragment, null, ' 至 ', h('time', { dateTime: end }, endLabel)),
      !event.occurred_start_at && ' · 创建时间'),
    h('h3', { style: { margin: '4px 0 6px', fontSize: 15, overflowWrap: 'anywhere' } },
      h('button', { type: 'button', id: 'memoryhub-event-' + event.id, style: timelineStyles.eventLink,
        onClick: () => open(event.id) }, event.title)),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      h('span', { style: { ...timelineStyles.badge, background: graphColor(event.event_type) + '42' } }, eventTypes.get(event.event_type) ?? event.event_type),
      h('span', { style: event.phase === 'sealed' ? timelineStyles.badge : { ...timelineStyles.badge, background: 'var(--dsw-alias-interactive-bg-hover,#d7f8f0)', color: 'var(--dsw-alias-state-success-primary,#11645d)' } }, event.phase === 'sealed' ? '已封存' : '进行中'),
      event.status === 'released' && h('span', { style: timelineStyles.badge }, '已退出使用'),
      event.retained && h('span', { style: { ...timelineStyles.badge, color: 'var(--dsw-alias-state-warn-primary,#835319)', background: 'var(--dsw-alias-interactive-bg-hover,#fff0d6)' } }, '已标记保留')))
}

// Follow the host grid during sidebar drags, collapse animations and window changes.
// Both supported DSH shells put the main column immediately before the right bar.
function useWorkspaceBounds(open: boolean) {
  const panel = React.useRef(null)
  React.useLayoutEffect(() => {
    const root = panel.current as HTMLElement | null
    if (!open || !root) return
    root.focus({ preventScroll: true })
    const frame = root.closest('[data-shell-overlay]')?.parentElement
    const main = frame?.querySelector(':scope > [data-rightbar-col]')?.previousElementSibling
    if (!main) return
    const measure = () => {
      const rect = main.getBoundingClientRect()
      root.style.left = Math.max(0, rect.left) + 'px'
      root.style.top = Math.max(0, rect.top) + 'px'
    }
    const observer = new ResizeObserver(measure)
    observer.observe(main)
    window.addEventListener('resize', measure)
    measure()
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [open])
  return panel
}

const workspaceIcons = {
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6M12 7v.5',
  hide: 'M3 4h18v16H3z M9 4v16 M16 9l-3 3 3 3',
  show: 'M3 4h18v16H3z M9 4v16 M14 9l3 3-3 3',
  filter: 'M3 7h4m4 0h10M3 17h10m4 0h4 M7 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0 M13 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  refresh: 'M20 10a8.2 8.2 0 1 0-.7 6 M20 4v6h-6',
  close: 'M6 6l12 12M18 6L6 18',
  back: 'M20 12H4m7-7-7 7 7 7',
  ship: 'M7 13C10 5 16 2 22 2Q22 13 11 17L7 13Z M9 9L5 9L2 13L7 13 M15 15V19L11 22V17 M16 6.5a1.7 1.7 0 1 0 0 3.4a1.7 1.7 0 0 0 0-3.4 M7 17L3 21M4 16L2 18M8 20L6 22',
  timeline: 'M5 7v10M9 5h11M9 12h8M9 19h11M3 5a2 2 0 1 0 4 0a2 2 0 1 0-4 0M3 19a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  demo: 'M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2zM19 2v4m-2-2h4',
  pause: 'M9 5v14M15 5v14',
  play: 'M6 4l13 8-13 8z',
}
function workspaceIcon(name: keyof typeof workspaceIcons, size = 17) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 1.7, 'aria-hidden': true },
    h('path', { d: workspaceIcons[name] }))
}
function workspaceAction(name: keyof typeof workspaceIcons, label: string, onClick: () => void, iconOnly = false, props = {}) {
  return h('button', { type: 'button', className: 'aster-action', 'aria-label': label, title: label, onClick, ...props },
    workspaceIcon(name, name === 'ship' ? 20 : 17), !iconOnly && h('span', null, label))
}

// Shell overlays outlive DSH's active session. Observe the native controls in
// capture phase (the workspace "+" stops propagation), never replay their action.
function isSessionNavigation(target: Element) {
  if (target.closest('[data-copy-version]')) return false
  const row = target.closest('[data-row-key^="session:"]')
  if (row) return !row.hasAttribute('aria-description') &&
    !target.closest('button, input, textarea, [role="button"], [contenteditable="true"]')
  const button = target.closest('button:not(:disabled)')
  if (!button) return false
  if (button.closest('[data-slot="sidebar.session.action"]')) return true
  if (!button.closest('[data-slot="sidebar"], [data-shell-leading]')) return false
  // The brand, compact header and workspace actions share the new-session shortcut.
  const primary = document.querySelector('[data-slot="sidebar.session.action"] button[aria-keyshortcuts]')
  const shortcut = button.getAttribute('aria-keyshortcuts')
  return Boolean(shortcut && shortcut === (primary?.getAttribute('aria-keyshortcuts') ?? 'Control+Alt+N'))
}

function EngineeringTimeline({ onSession }: { onSession: (id: string) => void }) {
  const [mode, setMode] = React.useState(null as 'libraries' | 'project' | null)
  const [configuredProject, setConfiguredProject] = React.useState(null as string | null)
  const [catalog, setCatalog] = React.useState(null as { libraries?: TimelineLibrary[], error?: string } | null)
  const [catalogAttempt, setCatalogAttempt] = React.useState(0)
  const [overviewOpen, setOverviewOpen] = React.useState(false)
  const [query, setQuery] = React.useState(null as TimelineQuery | null)
  const [result, setResult] = React.useState(null as { query: TimelineQuery, page?: TimelinePage, error?: string } | null)
  const [selectedEvent, setSelectedEvent] = React.useState(null as string | null)
  const [jump, setJump] = React.useState(null as GalaxyJump | null)
  const [mapOpen, setMapOpen] = React.useState(true)
  const [demo, setDemo] = React.useState(false)
  const [graphMode, setGraphMode] = React.useState(false)
  const [graphFocus, setGraphFocus] = React.useState('')
  const [deletionNotice, setDeletionNotice] = React.useState(false)
  const [moveNotice, setMoveNotice] = React.useState('')
  const [draft, setDraft] = React.useState(emptyFilters)
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [filterError, setFilterError] = React.useState(null as string | null)
  const toggle = React.useRef(null)
  const returnTo = React.useRef(null as string | null)
  const visibleDetail = React.useRef(null as string | null)
  React.useEffect(() => {
    if (!selectedEvent && returnTo.current && result?.query === query
      && (!graphMode || result?.page?.activity || result?.error)) {
      const target = (graphMode ? document.querySelector<HTMLElement>('#memoryhub-timeline [aria-label="三维记忆图"] select')
        : document.getElementById('memoryhub-event-' + returnTo.current))
        ?? document.getElementById('memoryhub-timeline-heading')
      target?.focus()
      returnTo.current = null
    }
  }, [selectedEvent, query, result, graphMode])
  React.useEffect(() => {
    const controller = new AbortController()
    fetch(timelinePath, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted && response.status === 204) {
          setMode(response.headers.get('X-MemoryHub-Library-Timeline') === 'enabled' ? 'libraries' : 'project')
          setConfiguredProject(response.headers.get('X-MemoryHub-Configured-Project'))
        }
      }).catch(() => {})
    return () => controller.abort()
  }, [])
  const panelOpen = query !== null
  const workspace = useWorkspaceBounds(panelOpen)
  React.useEffect(() => {
    if (!panelOpen) return
    function onNavigation(event: MouseEvent) {
      if (event.button === 0 && event.target instanceof Element && isSessionNavigation(event.target)) {
        dismiss()
      }
    }
    document.addEventListener('click', onNavigation, true)
    return () => document.removeEventListener('click', onNavigation, true)
  }, [panelOpen])
  const personalLibrary = query?.libraryId === 'me'
  // Knowledge is its own destination. Keep the timeline query intact for the return flight.
  const [knowledgeLibrary, setKnowledgeLibrary] = React.useState(false)
  const [paused, setPaused] = React.useState(false)
  React.useEffect(() => {
    if (mode !== 'libraries' || !panelOpen) return
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    async function loadCatalog() {
      try {
        const response = await fetch('/api/memoryhub/prompt-libraries', { credentials: 'same-origin',
          cache: 'no-store', signal: controller.signal })
        const value = await response.json()
        if (controller.signal.aborted) return
        if (response.status === 503 && value.state === 'starting') {
          retry = setTimeout(loadCatalog, 600)
          return
        }
        if (!response.ok || !Array.isArray(value.libraries)) throw new Error('Library catalog unavailable')
        const libraries: TimelineLibrary[] = value.libraries
        setCatalog({ libraries })
        setQuery(current => current && !current.libraryId ? { ...current,
          libraryId: (libraries.find(library => library.kind === 'chat') ?? libraries[0])?.id } : current)
      } catch {
        if (!controller.signal.aborted) setCatalog({ error: '暂时无法读取记忆库。' })
      }
    }
    void loadCatalog()
    return () => { controller.abort(); clearTimeout(retry) }
  }, [mode, panelOpen, catalogAttempt])
  React.useEffect(() => {
    if (!query || personalLibrary || knowledgeLibrary || (mode === 'libraries' && !query.libraryId)) return
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    const params = new URLSearchParams({ status: query.status, order: query.order, offset: String(query.offsets.at(-1)) })
    if (query.libraryId) params.set('library_id', query.libraryId)
    if (query.term) params.set('q', query.term)
    if (query.channel) params.set('channel', query.channel)
    if (query.fromTime) params.set('from_time', query.fromTime)
    if (query.untilTime) params.set('until_time', query.untilTime)
    if (query.eventType) params.set('event_type', query.eventType)
    if (query.retained) params.set('retained', query.retained)
    if (graphMode) params.set('activity', 'true')
    async function load() {
      try {
        const response = await fetch(`${timelinePath}?${params}`, {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (!response.ok) {
          const failure = response.status === 503 ? await response.json().catch(() => null) : null
          if (controller.signal.aborted) return
          if (failure?.state === 'starting') retry = setTimeout(load, 600)
          const error = response.status === 404 ? '所选记忆库不可用。'
            : response.status === 401 ? '请重新登录 DSH 后再试。'
              : response.status === 400 ? '筛选条件无效，请检查检索词和日期。'
                : serviceMessages.get(failure?.state) ?? '暂时无法读取事件。'
          setResult({ query, error })
          return
        }
        const page = await response.json()
        if (!controller.signal.aborted) setResult({ query, page })
      } catch {
        if (!controller.signal.aborted) setResult({ query, error: '暂时无法读取事件。' })
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(retry) }
  }, [query, mode, personalLibrary, knowledgeLibrary, graphMode])

  if (!mode) return null
  const current = result?.query === query && (!graphMode || result?.page?.activity || result?.error) ? result : null
  const page = current?.page
  const libraryReady = mode === 'project' || Boolean(query?.libraryId)
  function open() {
    setKnowledgeLibrary(false)
    setPaused(false)
    setMapOpen(true)
    setCatalog(null)
    setDraft(emptyFilters)
    setSearchOpen(false)
    setFilterError(null)
    setDeletionNotice(false)
    setMoveNotice('')
    setGraphMode(false)
    setGraphFocus('')
    setQuery({ status: 'all', order: 'newest', offsets: [0] })
  }
  function dismiss() {
    setOverviewOpen(false)
    setJump(null)
    setDemo(false)
    returnTo.current = null
    visibleDetail.current = null
    setSelectedEvent(null)
    setQuery(null)
  }
  function close() {
    dismiss()
    toggle.current?.focus()
  }
  function back() {
    returnTo.current = selectedEvent
    visibleDetail.current = null
    setSelectedEvent(null)
  }
  function refreshTimeline() {
    setQuery(current => current && current.libraryId === query?.libraryId ? { ...current } : current)
  }
  function changeLibrary(libraryId: string) {
    setOverviewOpen(false)
    returnTo.current = null
    visibleDetail.current = null
    setSelectedEvent(null)
    setDeletionNotice(false)
    setMoveNotice('')
    setGraphFocus('')
    setQuery(current => current && { ...current, libraryId, offsets: [0] })
  }
  function enterGalaxy(libraryId: string) {
    if (libraryId !== query?.libraryId) {
      changeLibrary(libraryId)
      setDraft(emptyFilters)
      setFilterError(null)
      setSearchOpen(false)
      setQuery({ libraryId, status: 'all', order: 'newest', offsets: [0] })
    }
    setGraphMode(false)
  }
  function flyHome() {
    if (jump || !query) return
    // Start at the planet even when the graph has a side inspector or has scrolled.
    const planet = workspace.current.querySelector('.aster-sky canvas')?.getBoundingClientRect()
    const area = workspace.current.getBoundingClientRect()
    const top = workspace.current.querySelector('.aster-bar').getBoundingClientRect().bottom
    const visible = planet && planet.top + planet.height / 2 > top && planet.top + planet.height / 2 < area.bottom
    setJump({ id: query.libraryId ?? '', returning: true,
      x: visible ? (planet.left + planet.width / 2 - area.left) / area.width : .5,
      y: visible ? (planet.top + planet.height / 2 - top) / (area.bottom - top) : .5,
      color: demo || personalLibrary ? '#ffd39e' : knowledgeLibrary ? '#96baff' : coreColor })
  }
  function arriveAtDestination() {
    if (!jump || !query || (!jump.returning && jump.id !== 'knowledge' && query.libraryId !== jump.id)) return
    setOverviewOpen(false)
    setSearchOpen(false)
    if (jump.returning) {
      if (selectedEvent) back()
      setDemo(false)
      setKnowledgeLibrary(false)
      setGraphMode(false)
      setMapOpen(true)
    } else if (jump.id === 'knowledge') setKnowledgeLibrary(true)
    else setGraphMode(true)
    workspace.current?.focus({ preventScroll: true })
  }
  function openEvent(eventId: string) {
    visibleDetail.current = eventId
    setDeletionNotice(false)
    setSelectedEvent(eventId)
    setGraphFocus(eventId)
  }
  function eventDeleted(eventId: string) {
    refreshTimeline()
    if (visibleDetail.current !== eventId) return
    visibleDetail.current = null
    returnTo.current = eventId
    setSelectedEvent(current => current === eventId ? null : current)
    setGraphFocus(current => current === eventId ? '' : current)
    setDeletionNotice(true)
  }
  function eventMoved(eventId: string, libraryId: string, name: string) {
    if (visibleDetail.current !== eventId) { refreshTimeline(); return }
    changeLibrary(libraryId)
    setDraft(emptyFilters)
    setFilterError(null)
    setQuery({ libraryId, status: 'all', order: 'newest', offsets: [0] })
    setMoveNotice(`事件已移至 ${name}。`)
    visibleDetail.current = eventId
    setSelectedEvent(eventId)
  }
  function applyFilters(filters: TimelineFilterDraft) {
    if (!query) return
    if (filters.start && filters.end && filters.start > filters.end) {
      setFilterError('开始日期不能晚于结束日期。')
      return
    }
    try {
      const term = filters.term.trim()
      const fromTime = timelineBoundary(filters.start, 0), untilTime = timelineBoundary(filters.end, 1)
      setFilterError(null)
      setQuery({ ...query, term, channel: term ? filters.channel : undefined, fromTime, untilTime, offsets: [0] })
    } catch {
      setFilterError('请选择有效的日期。')
    }
  }
  const button = (label: string, props: object) =>
    h('button', { type: 'button', style: timelineStyles.control, ...props }, label)
  const timelineView = !personalLibrary && !knowledgeLibrary
  const showingGraph = !selectedEvent && graphMode && timelineView
  const filtered = query && (query.term || query.fromTime || query.untilTime || query.eventType || query.retained || query.status !== 'all' || query.order !== 'newest')
  const atlas = demo || graphMode && !selectedEvent && !knowledgeLibrary
  const showOverview = mode === 'libraries' && mapOpen && !graphMode && !demo && !knowledgeLibrary
  const motion = { paused, setPaused }
  const homeButton = mode === 'libraries' && (atlas || knowledgeLibrary) && workspaceAction('ship', '星系总览', flyHome, false, {
    className: 'aster-action aster-ship', title: '跃迁回星系总览', disabled: Boolean(jump) })
  const colorIndex = catalog?.libraries?.findIndex(library => library.id === query?.libraryId) ?? -1
  const coreColor = galaxyColors[Math.max(0, colorIndex) % galaxyColors.length]
  const viewingLibrary = overviewOpen && timelineView && !selectedEvent && !graphMode && query?.libraryId
  function renamed(library: TimelineLibrary) {
    setCatalog(current => current?.libraries ? { libraries: current.libraries.map(item =>
      item.id === library.id ? library : item) } : current)
    setCatalogAttempt(value => value + 1)
    document.dispatchEvent(new CustomEvent('asterism-library-renamed', { detail: library }))
  }
  const heading = knowledgeLibrary ? '文档库' : personalLibrary ? '个人记忆' : selectedEvent ? '事件详情' : viewingLibrary ? '记忆库详情' : graphMode ? '三维记忆图' : '事件时间线'
  return h(React.Fragment, null,
    h(AsterismEntry, { toggle, open: panelOpen, onClick: () => query ? close() : open() }),
    query && h('aside', { id: 'memoryhub-timeline', ref: workspace, tabIndex: -1, 'aria-label': 'Asterism 记忆库',
      onKeyDown: event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.stopPropagation()
        if (jump) setJump(null)
        else if (demo) setDemo(false)
        else if (knowledgeLibrary) flyHome()
        else if (selectedEvent) back()
        else if (viewingLibrary) setOverviewOpen(false)
        else if (searchOpen) setSearchOpen(false)
        else close()
      } },
    h('style', null, libraryStyles),
    h('header', { className: 'aster-bar' },
      galaxyMark(26), h('strong', null, 'Asterism'),
      h('div', { className: 'aster-tools', style: jump ? { pointerEvents: 'none' } : undefined },
        demo ? workspaceAction('back', '返回记忆库', () => setDemo(false), false, { autoFocus: true })
          : h(React.Fragment, null,
            !selectedEvent && timelineView && workspaceAction('demo', '示例星图', () => setDemo(true)),
            mode === 'libraries' && !graphMode && !knowledgeLibrary && workspaceAction(mapOpen ? 'hide' : 'show', mapOpen ? '收起星图' : '展开星图',
              () => setMapOpen(!mapOpen), false, { 'aria-expanded': mapOpen, 'aria-controls': 'aster-universe' }),
          ),
        workspaceAction('close', '关闭', close, true, { className: 'aster-action aster-close' }))),
    jump && h(GalaxyTransit, { jump, arrive: arriveAtDestination, finish: () => setJump(null) }),
    h('div', { className: 'aster-panes', 'data-split': showOverview || atlas, 'data-atlas': atlas },
    h(WorkspaceSky, { paused }),
    atlas && homeButton,
    demo ? h('section', { className: 'aster-feed' }, h(ExampleAtlas, motion)) : h(React.Fragment, null,
    showOverview && h(LibraryUniverse, { libraries: catalog?.libraries ?? [], selected: query.libraryId, onChoose: enterGalaxy, onJump: setJump, ...motion }),
    h('section', { className: 'aster-feed', 'data-knowledge': knowledgeLibrary, 'aria-labelledby': 'memoryhub-timeline-heading' },
    h('header', { className: 'aster-feed-head' },
      h('h2', { id: 'memoryhub-timeline-heading', tabIndex: -1 }, heading),
      mode === 'project' && h('span', { style: timelineStyles.rowMeta }, page?.project_name ?? '已绑定项目'),
      selectedEvent && workspaceAction('back', graphMode ? '返回三维图' : '返回时间线', back, false, { autoFocus: true }),
      selectedEvent && !graphMode && page?.events.some(event => event.id === selectedEvent)
        && button('在三维图定位', { onClick: () => { setGraphMode(true); back() } }),
      viewingLibrary && workspaceAction('back', '返回时间线', () => setOverviewOpen(false)),
      !viewingLibrary && !selectedEvent && libraryReady && timelineView && h(React.Fragment, null,
        workspaceAction('refresh', '刷新', () => {
          setCatalogAttempt(value => value + 1)
          refreshTimeline()
        }, true),
        workspaceAction('filter', searchOpen ? '收起筛选' : '搜索和日期筛选', () => setSearchOpen(!searchOpen), true,
          { 'aria-expanded': searchOpen, 'aria-controls': 'memoryhub-timeline-filters', 'data-filtered': Boolean(filtered) }))),
    !knowledgeLibrary && h('div', { className: 'aster-toolbar' },
      mode === 'libraries' && !catalog && h('span', { role: 'status' }, '正在读取记忆库…'),
      catalog?.error && h('span', { role: 'alert' }, catalog.error, ' ', button('重试', { onClick: () => {
        setCatalog(null)
        setCatalogAttempt(catalogAttempt + 1)
      } })),
      catalog?.libraries?.length === 0 && h('span', { role: 'status' }, '暂无记忆库。'),
      catalog?.libraries && h('select', { 'aria-label': '浏览记忆库', style: timelineStyles.control,
        value: query.libraryId ?? '', onChange: event => enterGalaxy(event.target.value) },
        h('option', { value: 'me' }, 'Me · 个人记忆'),
        catalog.libraries.map(library =>
        h('option', { key: library.id, value: library.id }, library.kind === 'chat' ? 'Chat'
          : `${library.kind === 'project' ? '项目库' : '自建库'} · ${library.name}`))),
      query.libraryId && timelineView && !graphMode && !selectedEvent && !viewingLibrary &&
        workspaceAction('info', '库详情', () => setOverviewOpen(true)),
    ),
    !knowledgeLibrary && moveNotice && h('p', { role: 'status', style: timelineStyles.message }, moveNotice),
    knowledgeLibrary ? h(KnowledgeLibrary, { homeButton, enableAnswers: managementOnly }) : personalLibrary ? h(MeLibrary, { graphMode, setGraphMode, ...motion, onSession: id => { close(); onSession(id) }, onOpenSource: (eventId, libraryId) => {
      changeLibrary(libraryId)
      setGraphMode(false)
      openEvent(eventId)
    } }) : viewingLibrary ? h(LibraryOverviewPanel, { key: query.libraryId, libraryId: query.libraryId,
      catalogName: catalog?.libraries?.find(item => item.id === query.libraryId)?.name,
      onImported: refreshTimeline,
      onDeleted: replacement => {
        setCatalog(null)
        setCatalogAttempt(n => n + 1)
        changeLibrary(replacement ?? catalog?.libraries?.find(item => item.kind === 'chat')?.id)
        setDraft(emptyFilters)
        setQuery({ libraryId: replacement ?? catalog?.libraries?.find(item => item.kind === 'chat')?.id,
          status: 'all', order: 'newest', offsets: [0] })
      },
      onRenamed: renamed, onSession: id => { close(); onSession(id) } })
      : selectedEvent ? h(EventDetails, { key: `${query.libraryId ?? ''}:${selectedEvent}`, eventId: selectedEvent,
      libraryId: query.libraryId, fromChat: catalog?.libraries?.some(item => item.id === query.libraryId && item.kind === 'chat'),
      projectInsights: !query.libraryId || query.libraryId === configuredProject,
      onSaved: refreshTimeline, onDeleted: eventDeleted, onMoved: eventMoved }) : libraryReady && h(React.Fragment, null,
    deletionNotice && h('p', { role: 'status', style: timelineStyles.message }, '事件已删除。'),
    searchOpen && h('div', { className: 'aster-filters', style: timelineStyles.filters },
      h('label', { style: timelineStyles.label }, '状态',
        h('select', { style: timelineStyles.control, value: query.status,
          onChange: event => setQuery({ ...query, status: event.target.value, offsets: [0] }) },
        h('option', { value: 'all' }, '全部'), h('option', { value: 'active' }, '有效'),
        h('option', { value: 'released' }, '已退出使用'))),
      h('label', { style: timelineStyles.label }, '排序',
        h('select', { style: timelineStyles.control, value: query.order,
          onChange: event => setQuery({ ...query, order: event.target.value, offsets: [0] }) },
        h('option', { value: 'newest' }, '最近发生在前'), h('option', { value: 'oldest' }, '最早发生在前'))),
      h('label', { style: timelineStyles.label }, '类型',
        h('select', { style: timelineStyles.control, value: query.eventType ?? '',
          onChange: event => setQuery({ ...query, eventType: event.target.value, offsets: [0] }) },
        h('option', { value: '' }, '全部类型'), [...eventTypes].map(([type, label]) => h('option', { key: type, value: type }, label)))),
      h('label', { style: timelineStyles.label }, '保留',
        h('select', { style: timelineStyles.control, value: query.retained ?? '',
          onChange: event => setQuery({ ...query, retained: event.target.value, offsets: [0] }) },
        h('option', { value: '' }, '全部'), h('option', { value: 'true' }, '已标记保留'), h('option', { value: 'false' }, '未标记')))),
    (searchOpen || filtered) && h('section', { style: timelineStyles.search },
      filtered && button('重置全部筛选', { onClick: () => {
        setDraft(emptyFilters)
        setFilterError(null)
        setQuery({ libraryId: query.libraryId, status: 'all', order: 'newest', offsets: [0] })
      } }),
      searchOpen && h('form', { id: 'memoryhub-timeline-filters', style: timelineStyles.searchForm,
        onSubmit: event => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const filters = { ...draft, start: String(fields.get('start') ?? ''), end: String(fields.get('end') ?? '') }
          setDraft(filters)
          applyFilters(filters)
        } },
        h('label', { style: timelineStyles.searchLabel }, '检索词',
          h('input', { type: 'search', maxLength: 200, style: timelineStyles.control, value: draft.term,
            placeholder: '输入关键词或别名',
            onChange: event => setDraft({ ...draft, term: event.target.value }) })),
        h('label', { style: timelineStyles.searchLabel }, '匹配范围',
          h('select', { style: timelineStyles.control, value: draft.channel,
            onChange: event => setDraft({ ...draft, channel: event.target.value }) },
          h('option', { value: 'all' }, '所有检索内容'), h('option', { value: 'keywords' }, '关键词'),
          h('option', { value: 'aliases' }, '别名'), h('option', { value: 'text' }, '标题、摘要、归档文本'))),
        h('label', { style: timelineStyles.searchLabel }, '开始日期',
          h('input', { type: 'date', name: 'start', style: timelineStyles.control, value: draft.start,
            onChange: event => setDraft({ ...draft, start: event.target.value }) })),
        h('label', { style: timelineStyles.searchLabel }, '结束日期',
          h('input', { type: 'date', name: 'end', style: timelineStyles.control, value: draft.end,
            onChange: event => setDraft({ ...draft, end: event.target.value }) })),
        h('p', { style: { ...timelineStyles.rowMeta, gridColumn: '1 / -1', margin: 0 } }, '使用浏览器时区，包含所选结束日期。'),
        filterError && h('p', { role: 'alert', style: { gridColumn: '1 / -1', margin: 0, color: 'var(--dsw-alias-state-error-primary,#9a3227)' } }, filterError),
        h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: 8 } },
          button('应用筛选', { type: 'submit' }),
          button('清除搜索和日期', { onClick: () => { setDraft(emptyFilters); applyFilters(emptyFilters) } })))),
    !current && h('p', { role: 'status', style: timelineStyles.message }, '正在读取事件…'),
    current?.error && h('div', { role: 'alert', style: timelineStyles.message }, current.error, ' ',
      button('重试', { onClick: () => setQuery({ ...query }) })),
    page && (showingGraph
      ? h(MemoryGraph, { coreColor, ...motion, nodes: page.events.map(event => ({ id: event.id, title: event.title, type: event.event_type,
        retained: event.retained, released: event.status === 'released', date: event.occurred_end_at ?? event.occurred_start_at ?? event.created_at,
        activity: page.activity?.[event.id] })), focus: graphFocus, onFocus: setGraphFocus, onOpen: openEvent, itemLabel: '打开事件详情' })
      : page.events.length
      ? h('ol', { 'aria-label': '记忆事件', style: timelineStyles.list },
        page.events.map(event => h(TimelineEvent, { key: event.id, event, open: openEvent })))
      : h('div', { className: 'aster-empty', role: 'status' }, workspaceIcon('timeline', 32),
        h('strong', null, filtered ? '没有匹配的事件' : '暂无事件'),
        h('span', null, filtered ? '试试其他关键词或日期范围。' : '这个记忆库的事件会按时间显示在这里。'),
        !filtered && workspaceAction('demo', '查看示例', () => setDemo(true)))),
    page && (query.offsets.length > 1 || page.next_offset !== null) &&
      h('nav', { 'aria-label': '事件分页', style: timelineStyles.pagination },
        button('上一页', { disabled: query.offsets.length === 1,
          onClick: () => setQuery({ ...query, offsets: query.offsets.slice(0, -1) }) }),
        h('span', { role: 'status' }, `第 ${query.offsets.length} 页`),
        button('下一页', { disabled: page.next_offset === null,
          onClick: () => setQuery({ ...query, offsets: [...query.offsets, page.next_offset] }) }))))))))
}

const libraryStyles = `
  #memoryhub-timeline {--line:var(--dsw-alias-border-l3,#dedee2);--sub:var(--dsw-alias-label-secondary,#666976);
    --over:var(--dsw-alias-interactive-bg-hover,#8882);position:fixed;inset:var(--dsh-frame-top-clearance,0px) 0 0 var(--dsh-windows-sidebar-width,0px);
    z-index:14;pointer-events:auto;container:workspace / inline-size;display:flex;flex-direction:column;overflow:hidden;
    background:var(--dsw-alias-bg-base,#f6f7f9);color:var(--dsw-alias-label-primary,#20212a);
    font:13px/1.5 var(--dsw-font-family,system-ui);-webkit-app-region:no-drag}
  #memoryhub-timeline:focus {outline:none}
  [data-ds-dark-theme] #memoryhub-timeline {color-scheme:dark}
  #memoryhub-timeline :is(button,select,input,textarea) {font-family:inherit;box-sizing:border-box}
  #memoryhub-timeline :is(button,select):not(:disabled) {cursor:pointer}
  #memoryhub-timeline button:not(:disabled):hover {filter:brightness(.94)}
  #memoryhub-timeline :focus-visible {outline:2px solid var(--dsw-alias-state-business-primary,#5784ee);outline-offset:2px}
  #memoryhub-timeline ol[aria-label="记忆事件"] li:hover {background:var(--over)}
  #memoryhub-timeline ol[aria-label="记忆事件"] li h3 button:hover {text-decoration:underline}
  .aster-bar,.aster-feed-head,.aster-tools,.aster-toolbar,.aster-action {display:flex;align-items:center;gap:8px}
  .aster-bar {padding:0 14px 0 19px;border-bottom:1px solid var(--line);flex:0 0 55px}
  .aster-bar strong {font-size:16px;letter-spacing:.01em}
  .aster-mode {font-size:11px;color:var(--sub);border:1px solid var(--line);border-radius:6px;padding:1px 6px}
  .aster-tools {margin-left:auto;gap:4px}
  .aster-action {border:0;border-radius:8px;gap:6px;justify-content:center;min-width:32px;height:32px;
    font-size:13px;background:transparent;color:var(--sub);padding:0 9px;white-space:nowrap}
  .aster-action:not(:has(span)) {padding:0}
  .aster-action:is(:hover,:focus-visible),.aster-action[data-filtered=true],.aster-feed-head .aster-action[aria-expanded=true] {background:var(--over);color:inherit}
  .aster-action[data-filtered=true] {color:var(--dsw-alias-state-business-primary,#5784ee)}
  .aster-action.aster-ship {color:#bed6ff;background:#21314c;border:1px solid #3a5176;border-radius:10px}
  .aster-action.aster-ship:not(:disabled):hover {background:#30496f;color:#fff}
  .aster-ship svg {transition:transform .2s ease}
  @media(prefers-reduced-motion:no-preference) {.aster-ship:hover svg {transform:translate(1px,-1px)}}
  .aster-action.aster-close {margin-left:42px}
  body:has(#memoryhub-timeline) .aster-service {top:calc(var(--dsh-frame-top-clearance,0px) + 10px);bottom:auto;right:51px}
  body:has(#memoryhub-timeline) .aster-service .aster-status {top:42px;bottom:auto;right:-35px}
  body:has(#memoryhub-timeline) .aster-entry {z-index:13}
  .aster-transit {position:absolute;inset:56px 0 0;width:100%;height:calc(100% - 56px);z-index:3;cursor:progress;opacity:0}
  .aster-panes {--rail:clamp(364px,38%,520px);--plot-height:max(345px,48%);position:relative;isolation:isolate;flex:1;min-height:0;
    display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);background:#090b14;color:#eff3ff;color-scheme:dark;
    --dsw-alias-bg-base:#101525;--dsw-alias-bg-layer-1:#131a2c;--dsw-alias-bg-layer-2:#1b2335;
    --dsw-alias-label-primary:#edf1ff;--dsw-alias-label-secondary:#b4bfd8;--dsw-alias-label-tertiary:#99a8c5;
    --dsw-alias-border-l3:#b4cafa28;--dsw-alias-border-l2:#536080;--dsw-alias-interactive-bg-hover:#a6bbff17;
    --dsw-alias-button-primary-fill:#c3d6ff;--dsw-alias-label-primary-foreground:#152034;--dsw-alias-state-business-primary:#accaff;
    --sub:#b4bfd8;--line:#b4cafa28;--over:#a6bbff17}
  .aster-backdrop {position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:-1}
  .aster-panes[data-split=true] {grid-template-columns:minmax(0,1fr) var(--rail)}
  .aster-panes > .aster-ship {position:absolute;right:calc(var(--rail) + 16px);top:14px;z-index:2}
  .aster-feed {display:flex;flex-direction:column;min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;
    background:#080e1d47;box-shadow:inset 1px 0 var(--line);container:feed / inline-size}
  .aster-panes[data-atlas=true] .aster-feed {grid-column:2;container-type:normal}
  .aster-panes[data-atlas=true] .aster-feed > section[aria-label="三维记忆图"] {flex:1 0 auto}
  .aster-feed[data-knowledge=true] {background:none;box-shadow:none}
  .aster-feed[data-knowledge=true] > .aster-feed-head {position:absolute;width:1px;height:1px;overflow:hidden;padding:0;clip-path:inset(50%)}
  .aster-feed-head {padding:16px 18px 10px;gap:4px;flex-wrap:wrap}
  .aster-feed-head h2 {margin:0 auto 0 0;font-size:17px;line-height:32px;font-weight:620}
  .aster-toolbar {padding:0 18px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
  .aster-toolbar select {min-width:0;flex:1;max-width:440px}
  .aster-toolbar:empty {display:none}
  .aster-feed > :is(header,nav,.aster-toolbar,.aster-filters) {flex-shrink:0}
  .aster-feed > section[aria-label="三维记忆图"],.aster-feed > ol {flex:1}
  .aster-feed .aster-filters label {flex:1 1 140px}
  .aster-feed .aster-filters select {flex:1;min-width:0}
  .aster-feed form :is(input,select) {width:100%;min-width:0}
  .aster-feed:has(.aster-filters) > :is(section,ol) {flex-shrink:0;max-height:none!important;overflow:visible!important}
  .aster-feed:has(.aster-filters) > ol {flex-basis:auto}
  .aster-empty {flex:1;display:flex;flex-direction:column;gap:7px;justify-content:center;align-items:center;
    padding:24px 15px clamp(30px,8vh,96px);color:var(--sub);text-align:center;font-size:13px}
  .aster-empty > svg {opacity:.65;margin-bottom:10px}
  .aster-empty strong {color:var(--dsw-alias-label-primary,#25272f);font-size:16px;font-weight:550}
  .aster-empty button {margin-top:10px;border:1px solid var(--line)}
  @container workspace (max-width:770px) {
    .aster-panes[data-split=true] {grid-template-columns:minmax(0,1fr);grid-template-rows:var(--plot-height) minmax(280px,1fr);overflow:auto}
    .aster-panes[data-atlas=true] .aster-feed {grid-column:1;grid-row:2}
    .aster-panes > .aster-ship {right:12px;top:10px}
    .aster-bar {padding-inline:12px}
    .aster-mode {display:none}
  }
  @container workspace (max-width:460px) {
    .aster-tools .aster-action span,.aster-bar strong {display:none}
    .aster-tools .aster-action {padding:0}
  }
  @container feed (max-width:345px) {
    .aster-feed form#memoryhub-timeline-filters {grid-template-columns:minmax(0,1fr)!important}
  }`

const timelineStyles = {
  toggle: { position: 'fixed', right: 16, bottom: 72, zIndex: 12, pointerEvents: 'auto', cursor: 'pointer',
    border: '1px solid #243d37', borderRadius: 9, padding: '9px 15px', background: '#164c40', color: '#fff', fontWeight: 600 },
  panel: { position: 'fixed', right: 12, bottom: 118, zIndex: 12, pointerEvents: 'auto', boxSizing: 'border-box',
    width: 'min(600px, calc(100vw - 24px))', maxHeight: 'min(800px, calc(100dvh - 132px))',
    display: 'flex', flexDirection: 'column', color: 'var(--dsw-alias-label-primary,#162c42)', background: 'var(--dsw-alias-bg-layer-1,#fff)',
    border: '1px solid var(--dsw-alias-border-l2,#d4dfe7)', borderRadius: 18, boxShadow: '0 22px 70px #0004, 0 3px 15px #0002', fontSize: 13 },
  header: { display: 'flex', alignItems: 'center', gap: 12, padding: '16px 20px' },
  eyebrow: { fontSize: 11, letterSpacing: '0.12em', fontWeight: 700, color: 'var(--dsw-alias-label-secondary,#227870)' },
  rowMeta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary,#52667b)', overflowWrap: 'anywhere' },
  filters: { display: 'flex', flexWrap: 'wrap', gap: '8px 12px', padding: '10px 18px', borderBottom: '1px solid var(--dsw-alias-border-l3,#e0e7ee)' },
  search: { padding: '8px 18px', borderBottom: '1px solid var(--dsw-alias-border-l3,#dce6e1)', overflowY: 'auto', maxHeight: '38dvh' },
  searchForm: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, paddingTop: 8 },
  searchLabel: { display: 'grid', gap: 4, minWidth: 0, color: 'var(--dsw-alias-label-secondary,#365047)' },
  label: { display: 'flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary,#52667b)', fontSize: 12 },
  control: { border: '1px solid var(--dsw-alias-border-l3,#d2dce6)', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2,#fff)', color: 'var(--dsw-alias-label-primary,#20354b)', padding: '6px 9px', fontSize: 12, lineHeight: 1.5 },
  list: { listStyle: 'none', minHeight: 0, overflowY: 'auto', margin: 0, padding: '0 20px',
    background: 'linear-gradient(90deg, transparent 27px,var(--dsw-alias-border-l3,#dce5ed) 27px 28px, transparent 28px)' },
  item: { padding: '15px 0', borderBottom: '1px solid var(--dsw-alias-border-l3,#edf1f5)' },
  eventLink: { padding: 0, border: 0, background: 'transparent', color: 'var(--dsw-alias-label-primary,#152d45)',
    cursor: 'pointer', textAlign: 'left', font: 'inherit', overflowWrap: 'anywhere', maxWidth: '100%' },
  badge: { borderRadius: 5, padding: '2px 7px', background: 'var(--dsw-alias-bg-layer-2,#eff3f8)', color: 'var(--dsw-alias-label-primary,#3f5367)', fontSize: 11 },
  message: { padding: '12px 18px', margin: 0, color: 'var(--dsw-alias-label-secondary,#365047)' },
  pagination: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 18px' },
}

// The native menu lives in a shadow root outside DSH's slot tree. Only measure its host.
// DSH owns the horizontal offset (including the collapsed sidebar) and caption height.
function AsterismEntry({ toggle, open, onClick }) {
  const [menuWidth, setMenuWidth] = React.useState(98)
  React.useLayoutEffect(() => {
    const menu = document.querySelector<HTMLElement>('[data-windows-menu]')
    if (!menu) return
    const measure = () => { if (menu.offsetWidth) setMenuWidth(menu.offsetWidth) }
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(menu)
    return () => observer.disconnect()
  }, [])
  return h('button', { type: 'button', ref: toggle, className: 'aster-entry', title: 'Asterism · 记忆库',
    'aria-label': 'Asterism', 'aria-expanded': open, 'aria-controls': 'memoryhub-timeline',
    style: { '--aster-menu-width': menuWidth + 'px' }, onClick }, galaxyMark(21), h('span', null, 'Asterism'))
}

function galaxyMark(size: number) {
  // Two spiral arms around a four-point star. Use the same silhouette at both sizes.
  const arm = 'M6.2 24.7C-1.4 17.4 15.9 3.4 26.8 6.9C33 8.9 30.6 15.8 24.6 18.9C28.9 14.3 28.4 10.7 24.6 10.2C16.6 9.2 3.8 19 6.2 24.7Z'
  return h('svg', { width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true, style: { flexShrink: 0 } },
    h('path', { d: arm, fill: 'currentColor' }),
    h('path', { d: arm, fill: 'currentColor', transform: 'rotate(180 18 18)' }),
    h('path', { d: 'M18 11 Q19 17 25 18 Q19 19 18 25 Q17 19 11 18 Q17 17 18 11', fill: 'currentColor' }),
    h('circle', { cx: 7, cy: 9, r: 1.65, fill: 'currentColor' }),
    h('circle', { cx: 29, cy: 27, r: 1.65, fill: 'currentColor' }))
}

const shellStyles = `
  .aster-entry,.aster-service button {cursor:pointer;border:none;padding:0;background:transparent;color:inherit;font:inherit}
  .aster-entry,.aster-service {position:fixed;pointer-events:auto;-webkit-app-region:no-drag;color:var(--dsw-alias-label-secondary,#45474e);z-index:16}
  .aster-entry {display:inline-flex;align-items:center;gap:5px;height:28px;border-radius:6px;padding:0 9px;right:16px;bottom:62px;font-size:14px;font-weight:550;background:var(--dsw-specific-sidebar-fill,#f4f4f6)}
  html[data-windows-titlebar]:not([data-fullscreen]) .aster-entry {
    left:calc(var(--dsh-windows-menu-start,48px) + var(--aster-menu-width) + 2px);right:auto;
    top:calc((var(--dsh-windows-titlebar-height,40px) - 28px)/2);bottom:auto;background:transparent
  }
  @media(max-width:490px){html[data-windows-titlebar] .aster-entry span {display:none}}
  .aster-service {right:16px;bottom:14px;font-size:13px;line-height:1.55}
  .aster-service .aster-star {display:grid;place-items:center;width:36px;height:36px;border-radius:50%}
  .aster-service .aster-star svg {color:var(--dsw-alias-label-tertiary,#757681);opacity:.52;transition:opacity .25s}
  .aster-service .aster-star[data-lit=true] svg {opacity:1;color:#e7a733;filter:drop-shadow(0 0 5px #ffbc4580)}
  [data-ds-dark-theme] .aster-service .aster-star[data-lit=true] svg {color:#ffe8a5}
  .aster-service .aster-status {position:absolute;bottom:44px;right:0;width:min(268px,calc(100vw - 32px));box-sizing:border-box;
    border:1px solid var(--dsw-alias-border-l2,#dedee2);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#19191b);
    border-radius:14px;box-shadow:0 12px 36px #0003;padding:16px}
  .aster-service .aster-status button {display:block;width:100%;border-radius:8px;padding:7px 0;background:var(--dsw-alias-interactive-bg-hover,#eeeef1)}
  .aster-service .aster-status button:disabled {opacity:.65;cursor:wait}
  .aster-entry:hover,.aster-entry[aria-expanded=true],.aster-service .aster-star:hover,
  html[data-windows-titlebar]:not([data-fullscreen]) .aster-entry:is(:hover,[aria-expanded=true]) {background:var(--dsw-alias-interactive-bg-hover,#8882);color:var(--dsw-alias-label-primary,#18191d)}
  .aster-entry:focus-visible,.aster-service button:focus-visible {outline:2px solid var(--dsw-alias-state-business-primary,#5784ee)}
`

function ConnectionCheck() {
  const [state, setState] = React.useState('idle')
  const [busy, setBusy] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  const [checked, setChecked] = React.useState('')
  const section = React.useRef(null)
  const retry = React.useRef(null)

  React.useEffect(() => {
    let timer, active
    let disposed = false
    let canRestart = false
    async function check(restart = false) {
      if (active || disposed) return
      clearTimeout(timer)
      const controller = new AbortController()
      active = controller
      setBusy(true)
      const timeout = setTimeout(() => controller.abort(), 5000)
      let next = 'offline'
      try {
        const response = await fetch('/api/memoryhub/health', {
          ...(restart && canRestart ? { method: 'POST', headers: { 'X-Asterism-Retry': '1' } } : {}),
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (response.status === 401) next = 'sign-in'
        else {
          const result = await response.json()
          if (response.ok && result.connected === true) next = 'connected'
          else if (serviceMessages.has(result.state)) next = result.state
        }
      } catch { if (controller.signal.aborted) next = 'timeout' }
      finally {
        clearTimeout(timeout)
        active = null
        if (!disposed) {
          setState(next)
          canRestart = ['startup-timeout', 'startup-failed', 'stopped', 'runtime-unavailable'].includes(next)
          setChecked(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
          setBusy(false)
          if (!document.hidden) timer = setTimeout(check, next === 'starting' ? 1300 : 30000)
        }
      }
    }
    const visible = () => { if (document.hidden) clearTimeout(timer); else void check() }
    retry.current = () => check(true)
    visible()
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      clearTimeout(timer)
      active?.abort()
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])
  React.useEffect(() => {
    if (!open) return
    const outside = event => { if (!section.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  const labels = {
    idle: '正在检查连接…', connected: '本地服务已连接',
    offline: '本地服务未连接', 'sign-in': '请重新登录 DSH 后再试。',
  }
  const status = serviceMessages.get(state) ?? labels[state]
  return h('section', { ref: section, className: 'aster-service', 'aria-label': 'Asterism 连接检查',
    onKeyDown: event => { if (event.key === 'Escape') { setOpen(false); section.current.querySelector('button')?.focus() } } },
    h('style', null, shellStyles),
    h('button', { type: 'button', className: 'aster-star', 'data-lit': state === 'connected',
      'aria-expanded': open, 'aria-label': 'Asterism · ' + status, title: 'Asterism · ' + status,
      onClick: () => { if (!open) void retry.current?.(); setOpen(!open) } },
      h('svg', { width: 23, height: 23, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true },
        h('path', { d: 'M12 1C13.7 9.1 14.9 10.3 23 12C14.9 13.7 13.7 14.9 12 23C10.3 14.9 9.1 13.7 1 12C9.1 10.3 10.3 9.1 12 1Z' }),
        h('path', { d: 'M19 1L20 4L23 5L20 6L19 9L18 6L15 5L18 4Z' }))),
    open && h('div', { className: 'aster-status' },
      h('strong', { style: { display: 'flex', alignItems: 'center', gap: 7 } }, galaxyMark(21), 'Asterism · 本地服务'),
      h('div', { role: 'status', style: { marginTop: 12 } }, status),
      h('div', { style: { color: 'var(--dsw-alias-label-tertiary)', margin: '3px 0 14px', fontSize: 12 } },
        checked && '上次检查 ' + checked),
      h('button', { type: 'button', disabled: busy, onClick: () => void retry.current?.() }, busy ? '正在检查…' : '重试连接')))
}

function apply(ctx: Context) {
  ctx.slots.inject('shell.overlay', () => {
    ctx.slots.register({ name: 'shell.overlay', id: 'memoryhub-connection-check', order: 90 }, ConnectionCheck)
    ctx.slots.register({ name: 'shell.overlay', id: 'memoryhub-engineering-timeline', order: 91 },
      () => h(EngineeringTimeline, { onSession: id => ctx.get('uiWorkspace')?.openSession(id) }))
    if (!managementOnly) return ctx.slots.register({ name: 'shell.overlay', id: 'memoryhub-session-launcher', order: 92 }, () => h(SessionLibraryLauncher, { host: ctx }))
  })
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock',
    id: 'memoryhub-session-library', order: 90 }, props => managementOnly
      ? h(DesktopWorkspaceBinding, { ...props, key: props.sessionId, host: ctx })
      : h(SessionLibraryLabel, { ...props, key: props.sessionId, host: ctx })))
}

module.exports = managementOnly ? { name: 'asterism-desktop-library', inject: ['slots'], apply }
  : { name: 'memoryhub-service-bridge', inject: ['slots', 'sessions', 'workspaces', 'uiWorkspace'], apply }
