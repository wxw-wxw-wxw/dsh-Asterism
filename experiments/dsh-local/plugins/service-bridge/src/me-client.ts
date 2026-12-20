type MeItem = {
  id: number, type: 'preference' | 'profile', title: string, content: string,
  status: 'active' | 'released', version: number, created_at: string, updated_at: string, source_record_id: string | null,
  source_session_id: string | null, source_event_seq: number | null,
  retained: boolean, activity: GraphActivity | null,
}
type MeDraft = Pick<MeItem, 'type' | 'title' | 'content'> & { source_record_id?: string }
type MeSuggestionDraft = MeDraft & { id: string, session_id: string, event_seq: number | null }
type MePage = { items: MeItem[], next_before: number | null }
type MeSource = { library_id: string, event_id: string, session_id: string, event_seq: number, text: string, truncated: boolean }
const meItemsPath = '/api/memoryhub/me-items'
const meSuggestionsPath = '/api/memoryhub/me-suggestions'

async function writeMe(path: string, body: object, method = 'POST') {
  const response = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(response.status === 409 ? '这条记忆已变化，请刷新后再试。'
    : response.status === 422 ? '请检查标题和内容长度。' : '未能确认操作结果，请刷新查看。')
  if (response.status === 204) return null
  return response.json()
}

function MeEditor({ draft, item, suggestionId, onSaved, onCancel }: {
  draft: MeDraft, item?: MeItem, suggestionId?: string, onSaved: () => void, onCancel: () => void,
}) {
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef(false)

  async function submit(form: HTMLFormElement) {
    if (pending.current || error) return
    const fields = new FormData(form)
    const title = String(fields.get('title') ?? '').trim(), content = String(fields.get('content') ?? '').trim()
    if (!title || !content) return
    const values = { type: fields.get('type'), title, content }
    pending.current = true
    setBusy(true)
    try {
      if (suggestionId) await writeMe(`${meSuggestionsPath}?${new URLSearchParams({ id: suggestionId, action: 'accept' })}`, values)
      else if (item) await writeMe(`${meItemsPath}?id=${item.id}`, { ...values, version: item.version,
        expected_updated_at: item.updated_at, action: 'edit' })
      else await writeMe(meItemsPath, { ...values, ...(draft.source_record_id && { source_record_id: draft.source_record_id }) })
      onSaved()
    } catch (error) { setError(error.message) }
    finally { pending.current = false; setBusy(false) }
  }

  return h('form', { 'aria-label': suggestionId ? '确认记忆建议' : item ? '编辑个人记忆' : '保存个人记忆', style: detailStyles.section,
    onSubmit: event => { event.preventDefault(); void submit(event.currentTarget) } },
    h('fieldset', { disabled: busy || Boolean(error), style: detailStyles.editor },
      h('label', { style: detailStyles.field }, '类型', h('select', { name: 'type', defaultValue: draft.type, style: timelineStyles.control },
        h('option', { value: 'preference' }, '偏好'), h('option', { value: 'profile' }, '个人资料'))),
      h('label', { style: detailStyles.field }, '标题', h('input', { name: 'title', defaultValue: draft.title,
        required: true, maxLength: 120, autoFocus: true, style: timelineStyles.control })),
      h('label', { style: detailStyles.field }, '内容', h('textarea', { name: 'content', defaultValue: draft.content,
        required: true, maxLength: 1000, rows: 5, style: timelineStyles.control }))),
    draft.source_record_id && h('p', null, '保存前请核对内容。此记忆会附上归档原文出处。'),
    error && h('p', { role: 'alert' }, error),
    h('div', { style: detailStyles.actions },
      detailButton(busy ? '保存中…' : '确认保存', { type: 'submit', disabled: busy || Boolean(error) }),
      detailButton('取消', { onClick: onCancel, disabled: busy })))
}

function MeSourceDetails({ item, onOpen }: { item: MeItem, onOpen: (eventId: string, libraryId: string) => void }) {
  const { result, retry } = usePanelRead<MeSource>(`/api/memoryhub/me-source?id=${item.id}`, '暂时无法读取原文。')
  const source = result?.value
  return h('div', { style: detailStyles.section },
    !result && h('p', { role: 'status' }, '正在读取来源…'),
    result?.error && h('p', { role: 'alert' }, '来源原文不可用。', ' ', detailButton('重试', { onClick: retry })),
    source && h(React.Fragment, null,
      h('p', { style: timelineStyles.rowMeta }, `DSH 会话 ${source.session_id} · 日志位置 ${source.event_seq}`),
      h('p', { style: detailStyles.text }, source.text),
      source.truncated && h('p', null, '此处显示原文开头。'),
      detailButton('打开来源事件', { onClick: () => onOpen(source.event_id, source.library_id) })))
}

function MeSuggestions({ onSaved, onSession }: { onSaved: () => void, onSession: (id: string) => void }) {
  const { result, retry } = usePanelRead<{ items: MeSuggestionDraft[] }>(meSuggestionsPath, '暂时无法读取待确认建议。')
  const [selected, setSelected] = React.useState(null as string | null)
  const [discard, setDiscard] = React.useState(null as string | null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef(false)
  const items = result?.value?.items ?? []
  async function dismiss(id: string) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try { await writeMe(`${meSuggestionsPath}?${new URLSearchParams({ id, action: 'dismiss' })}`, {}) }
    catch (error) { setError(error.message) }
    finally { setDiscard(null); retry(); pending.current = false; setBusy(false) }
  }
  return h('section', { 'aria-label': '待确认建议', style: detailStyles.section },
    h('div', { style: detailStyles.actions }, h('h3', { style: detailStyles.heading }, '待确认建议'),
      detailButton('刷新建议', { onClick: () => { setError(''); setSelected(null); setDiscard(null); retry() }, disabled: busy })),
    !result && h('p', { role: 'status' }, '正在读取建议…'),
    (error || result?.error) && h('p', { role: 'alert' }, error || result.error),
    result?.value && items.length === 0 && h('p', null, '暂无建议。可在已绑定的会话中发送「记忆建议：我偏好简洁回复」。'),
    items.map(suggestion => h('div', { key: suggestion.id, style: detailStyles.record },
      h('strong', null, suggestion.title), h('p', { style: detailStyles.text }, suggestion.content),
      h('p', { style: timelineStyles.rowMeta }, suggestion.event_seq === null ? '来源会话' : `来源会话 · 日志位置 ${suggestion.event_seq}`),
      selected === suggestion.id ? h(MeEditor, { draft: suggestion, suggestionId: suggestion.id, onSaved: () => {
        setSelected(null); onSaved(); retry()
      }, onCancel: () => { setSelected(null); retry() } }) :
        h('div', { style: detailStyles.actions },
          detailButton('打开来源会话', { onClick: () => onSession(suggestion.session_id) }),
          detailButton('审阅建议', { disabled: busy || selected !== null, onClick: () => { setDiscard(null); setSelected(suggestion.id) } }),
          discard === suggestion.id ? h(React.Fragment, null,
            detailButton('确认丢弃', { disabled: busy, onClick: () => dismiss(suggestion.id) }),
            detailButton('取消', { disabled: busy, onClick: () => setDiscard(null) })) :
            detailButton('丢弃建议', { disabled: busy || selected !== null, onClick: () => setDiscard(suggestion.id) })))))
}

function MeLibrary({ onOpenSource, onSession, graphMode, setGraphMode, paused, setPaused }: SkyMotion & {
  onOpenSource: (eventId: string, libraryId: string) => void, onSession: (id: string) => void,
  graphMode: boolean, setGraphMode: (value: boolean) => void,
}) {
  const [before, setBefore] = React.useState([] as number[])
  const [editor, setEditor] = React.useState(null as 'new' | MeItem | null)
  const [deleting, setDeleting] = React.useState(null as number | null)
  const [sourceId, setSourceId] = React.useState(null as number | null)
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [graphFocus, setGraphFocus] = React.useState('')
  const pending = React.useRef(false)
  const path = before.length ? `${meItemsPath}?before=${before.at(-1)}` : meItemsPath
  const { result, retry } = usePanelRead<MePage>(path, '暂时无法读取个人记忆。')
  const page = result?.value
  const returnTo = React.useRef('')
  React.useEffect(() => {
    if (!graphMode && page && returnTo.current) {
      document.getElementById('memoryhub-me-item-' + returnTo.current)?.focus()
      returnTo.current = ''
    }
  }, [graphMode, page])

  function locateItem(id: string) {
    returnTo.current = id
    setGraphMode(false)
  }

  function saved() {
    setEditor(null)
    setNotice('个人记忆已保存。')
    if (editor === 'new') setBefore([])
    retry()
  }

  async function change(item: MeItem, action: 'release' | 'reactivate' | 'delete' | 'set_retained') {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setNotice(''); setError('')
    try {
      await writeMe(`${meItemsPath}?id=${item.id}`, { action, version: item.version, expected_updated_at: item.updated_at,
        ...(action === 'set_retained' && { retained: !item.retained }) })
      const notices = { delete: '个人记忆已删除。', release: '已退出使用。', reactivate: '已恢复使用。',
        set_retained: item.retained ? '已取消保留。' : '已标记保留。' }
      setNotice(notices[action])
      if (action === 'delete') {
        setBefore([])
        setGraphFocus(current => current === String(item.id) ? '' : current)
      }
    } catch (error) { setError(error.message) }
    finally { setDeleting(null); retry(); pending.current = false; setBusy(false) }
  }

  return h('div', { style: graphMode ? { display: 'contents' } : detailStyles.body },
    notice && h('p', { role: 'status' }, notice), error && h('p', { role: 'alert' }, error),
    !editor && !graphMode && h(MeSuggestions, { onSession, onSaved: () => { setBefore([]); saved() } }),
    editor && h(MeEditor, { key: editor === 'new' ? 'new' : editor.id,
      draft: editor === 'new' ? { type: 'preference', title: '', content: '' } : editor,
      item: editor === 'new' ? undefined : editor, onSaved: saved, onCancel: () => { setEditor(null); retry() } }),
    !editor && h('div', { style: { ...detailStyles.actions, padding: graphMode ? '12px 18px 0' : '12px 0 0' } },
    !graphMode && detailButton('新建个人记忆', { disabled: busy, onClick: () => {
      setDeleting(null); setEditor('new'); setNotice(''); setError('')
    } }), detailButton('刷新个人记忆', { disabled: busy, onClick: retry })),
    !result && h('p', { role: 'status' }, '正在读取个人记忆…'),
    result?.error && h('p', { role: 'alert' }, result.error),
    page && !graphMode && !page.items.length && h('p', null, '此页暂无个人记忆。'),
    !editor && page && (graphMode ? h(MemoryGraph, { paused, setPaused,
      nodes: page.items.map(item => ({ id: String(item.id), title: item.title, type: item.type, date: item.created_at,
        released: item.status === 'released', retained: item.retained, activity: item.activity ?? undefined })),
      focus: graphFocus, onFocus: setGraphFocus, onOpen: locateItem, itemLabel: '定位个人记忆', retentionDisabled: busy,
      onToggleRetention: id => {
        const item = page.items.find(item => String(item.id) === id)
        if (item) void change(item, 'set_retained')
      },
    }) : h('ul', { style: detailStyles.records }, page.items.map(item => h('li', { key: item.id, style: detailStyles.record,
      id: 'memoryhub-me-item-' + item.id, tabIndex: -1 },
      h('strong', null, item.title),
      h('p', { style: timelineStyles.rowMeta }, `${item.type === 'preference' ? '偏好' : '个人资料'} · ${item.status === 'active' ? '有效' : '已退出使用'}`,
        item.retained && ' · 已标记保留'),
      h('p', { style: detailStyles.text }, item.content),
      h('div', { style: detailStyles.actions },
        detailButton('在三维图定位', { onClick: () => { setGraphFocus(String(item.id)); setGraphMode(true) } }),
        detailButton(item.retained ? '取消保留' : '标记保留', { disabled: busy, onClick: () => change(item, 'set_retained') }),
        detailButton('编辑', { disabled: busy, onClick: () => { setDeleting(null); setEditor(item) } }),
        detailButton(item.status === 'active' ? '退出使用' : '恢复使用', { disabled: busy,
          onClick: () => change(item, item.status === 'active' ? 'release' : 'reactivate') }),
        detailButton('删除', { disabled: busy, onClick: () => setDeleting(item.id) }),
        item.source_record_id && detailButton(sourceId === item.id ? '收起来源' : '查看来源', {
          'aria-expanded': sourceId === item.id, onClick: () => setSourceId(sourceId === item.id ? null : item.id) }),
        item.source_session_id && detailButton(item.source_event_seq === null ? '打开来源会话' : `打开来源会话 · 日志位置 ${item.source_event_seq}`,
          { onClick: () => onSession(item.source_session_id) })),
      deleting === item.id && h('div', { style: detailStyles.actions },
        h('span', null, '永久删除这条个人记忆？'), detailButton('取消', { disabled: busy, onClick: () => setDeleting(null) }),
        detailButton('确认删除', { disabled: busy, onClick: () => change(item, 'delete') })),
      sourceId === item.id && item.source_record_id && h(MeSourceDetails, { item, onOpen: onOpenSource }))))),
    !editor && page && (before.length > 0 || page.next_before !== null) && h('nav', { style: detailStyles.pager, 'aria-label': '个人记忆分页' },
      detailButton('上一页', { disabled: !before.length || busy, onClick: () => setBefore(before.slice(0, -1)) }),
      detailButton('下一页', { disabled: page.next_before === null || busy, onClick: () => setBefore([...before, page.next_before]) })))
}

function SessionMeAccessControl({ sessionId }: { sessionId: string }) {
  const path = `/api/memoryhub/me-access?${new URLSearchParams({ session_id: sessionId })}`
  const { result, retry } = usePanelRead<{ enabled: boolean }>(path, '暂时无法读取 Me 权限。')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const pending = React.useRef(false)
  const enabled = result?.value?.enabled
  async function toggle() {
    if (pending.current || typeof enabled !== 'boolean') return
    pending.current = true
    setBusy(true); setError('')
    try { await writeMe(path, { enabled: !enabled }, 'PUT') }
    catch (error) { setError(error.message) }
    finally { retry(); pending.current = false; setBusy(false) }
  }
  return h('div', { style: detailStyles.actions },
    typeof enabled === 'boolean' && detailButton(enabled ? '关闭本会话查询 Me' : '允许本会话查询 Me', {
      disabled: busy, onClick: toggle, 'aria-pressed': enabled,
    }),
    enabled && h('span', null, '查询结果会留在 DSH 会话历史中。'),
    result?.error && detailButton('重试读取 Me 权限', { onClick: retry }),
    error && h('span', { role: 'alert' }, error))
}
