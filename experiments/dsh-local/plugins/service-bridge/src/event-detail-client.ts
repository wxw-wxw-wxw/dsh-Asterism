type EventSummary = {
  goal: string, outcome: string, outcome_detail: string, facts: string[], decisions: string[],
  suggestions: string[], hypotheses: string[], next_steps: string[],
}
type EventDetail = {
  title: string, event_type: string, phase: string, status: string, retained: boolean, tags: string[],
  summary: EventSummary | null, updated_at: string,
}
type EventMetadata = Pick<EventDetail, 'event_type' | 'tags' | 'retained'>
type EventAction = 'release' | 'reactivate' | 'delete'
type ArchivedCursor = { record_offset: number, text_offset: number }
type ArchivedExcerpt = {
  record_id?: string,
  session_id: string, event_seq: number, event_type: string, occurred_at: string,
  text: string, text_offset: number, total_chars: number,
}
type ArchivedPage = { records: ArchivedExcerpt[], next: ArchivedCursor | null }
type UsageEntry = { kind: string, session_id: string | null, observed_at: string, submitted_at: string | null }
type UsagePage = { counts: Record<string, number>, submitted_counts: Record<string, number>, recent: UsageEntry[] }
type VectorIndexStatus = { state: string, failure_stage: string | null }

const sourceLabels = new Map([
  ['user/message', '用户'], ['assistant/message', '助手'], ['tool/call', '工具调用'], ['tool/result', '工具结果'],
])
const outcomes = new Map([['completed', '已完成'], ['incomplete', '未完成'], ['unverified', '未验证']])
const summaryGroups = [
  ['facts', '事实'], ['decisions', '决定'], ['suggestions', '建议'],
  ['hypotheses', '假设'], ['next_steps', '下一步'],
] as const
const usageLabels = new Map([
  ['search_hit', '搜索命中'], ['summary_read', '读取摘要'], ['source_read', '读取原文'],
  ['checkpoint_reference', '历史检查点引用'], ['user_view', '用户查看'],
])
const vectorIndexLabels = new Map([
  ['not_registered', '暂无向量索引任务'], ['pending', '待建向量索引'],
  ['failed', '向量索引构建失败'], ['ready', '向量索引任务已完成'],
])
const vectorFailureLabels = new Map([
  ['embedding', '生成向量'], ['chroma_write', '写入索引'], ['chroma_verify', '核验索引'],
])

function detailButton(label: string, props: object) {
  return h('button', { type: 'button', style: timelineStyles.control, ...props }, label)
}

function eventQuery(eventId: string, libraryId?: string) {
  const query = new URLSearchParams({ event_id: eventId })
  if (libraryId) query.set('library_id', libraryId)
  return query
}

function postEventChange(path: string, eventId: string, event: EventDetail, libraryId?: string, command?: object) {
  const query = eventQuery(eventId, libraryId)
  return fetch(`${path}?${query}`, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_updated_at: event.updated_at, ...command }),
  })
}

function usePanelRead<T>(path: string, failure: string) {
  const [result, setResult] = React.useState(null as { path: string, value?: T, error?: string, status?: number } | null)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        if (response.ok) {
          const value = await response.json()
          if (!controller.signal.aborted) setResult({ path, value })
          return
        }
        const error = response.status === 404 ? '事件已不存在，或不在所选记忆库。'
          : response.status === 401 ? '请重新登录 DSH 后再试。'
            : response.status === 409 ? '原文位置已变化，请返回原文首页。' : failure
        if (!controller.signal.aborted) setResult({ path, error, status: response.status })
      } catch {
        if (!controller.signal.aborted) setResult({ path, error: failure })
      }
    }
    void load()
    return () => controller.abort()
  }, [path, failure, attempt])
  return {
    result: result?.path === path ? result : null,
    refresh() { setAttempt(n => n + 1) },
    retry() { setResult(null); setAttempt(attempt + 1) },
  }
}

function EventSources({ eventId, libraryId }: { eventId: string, libraryId?: string }) {
  const [cursors, setCursors] = React.useState([{ record_offset: 0, text_offset: 0 }] as ArchivedCursor[])
  const [meDraft, setMeDraft] = React.useState(null as MeDraft | null)
  const [savedToMe, setSavedToMe] = React.useState(false)
  const cursor = cursors.at(-1)!
  const query = eventQuery(eventId, libraryId)
  query.set('record_offset', String(cursor.record_offset))
  query.set('text_offset', String(cursor.text_offset))
  const { result, retry } = usePanelRead<ArchivedPage>(`/api/memoryhub/event-source?${query}`, '暂时无法读取原文。')
  const page = result?.value
  return h('section', { id: 'memoryhub-event-sources', 'aria-label': '归档原文', style: detailStyles.section },
    h('p', { style: timelineStyles.rowMeta }, '本库保存的可见文本。按 DSH 会话和日志位置排列，略过系统注入等记录。'),
    savedToMe && h('p', { role: 'status' }, '已保存到 Me。'),
    meDraft && h(MeEditor, { draft: meDraft, onSaved: () => { setMeDraft(null); setSavedToMe(true) },
      onCancel: () => setMeDraft(null) }),
    !result && h('p', { role: 'status' }, '正在读取原文…'),
    result?.error && h('div', { role: 'alert' }, result.error, ' ',
      result.status === 409 ? detailButton('返回原文首页', { onClick: () => {
        if (cursors.length === 1) retry()
        else setCursors([cursors[0]])
      } })
        : detailButton('重试原文', { onClick: retry })),
    page && (page.records.length
      ? h('ol', { 'aria-label': '归档记录', style: detailStyles.records }, page.records.map(record =>
        h('li', { key: `${record.session_id}:${record.event_seq}`, style: detailStyles.record },
          h('strong', null, sourceLabels.get(record.event_type)),
          h('div', { style: timelineStyles.rowMeta },
            h('time', { dateTime: record.occurred_at }, timeFormat.format(new Date(record.occurred_at))),
            ` · 日志位置 ${record.event_seq}`),
          h('div', { style: timelineStyles.rowMeta }, `DSH 会话 ${record.session_id}`),
          record.text_offset > 0 && h('div', { style: timelineStyles.rowMeta }, '承接上一页的同一条记录'),
          h('p', { style: detailStyles.text }, record.text),
          !meDraft && libraryId && record.record_id && ['user/message', 'assistant/message'].includes(record.event_type)
            && detailButton(record.event_type === 'assistant/message' ? '审阅并保存助手建议' : '保存为个人记忆', {
              onClick: () => { setSavedToMe(false); setMeDraft({ type: 'preference', title: '',
                content: record.text.slice(0, 1000), source_record_id: record.record_id }) },
            }),
          record.text_offset + Array.from(record.text).length < record.total_chars
            && h('div', { style: timelineStyles.rowMeta }, '此记录下一页继续'))))
      : h('p', { role: 'status' }, page.next ? '本页扫描范围内没有可见原文，可以继续翻页。'
        : '从当前位置没有更多可见原文。')),
    page && (cursors.length > 1 || page.next) && h('nav', { 'aria-label': '原文分页', style: detailStyles.pager },
      detailButton('上一页原文', { disabled: cursors.length === 1, onClick: () => setCursors(cursors.slice(0, -1)) }),
      h('span', { role: 'status' }, `原文第 ${cursors.length} 页`),
      detailButton('下一页原文', { disabled: !page.next, onClick: () => setCursors([...cursors, page.next]) })))
}

function EventMetadataEditor({ eventId, libraryId, event, onSave, onCancel, onReload }: {
  eventId: string, libraryId?: string, event: EventDetail, onSave: (saved: EventDetail) => void,
  onCancel: () => void, onReload: () => void,
}) {
  const [tags, setTags] = React.useState(event.tags)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState(null as { text: string, reload?: boolean } | null)
  const pending = React.useRef(false)
  const tagInput = React.useRef(null)

  function tagsWithInput() {
    const tag = tagInput.current?.value.trim()
    return tag && !tags.includes(tag) ? [...tags, tag] : tags
  }
  function addTag() {
    setTags(tagsWithInput())
    tagInput.current.value = ''
    tagInput.current.focus()
  }
  async function save(form: HTMLFormElement) {
    if (pending.current || error?.reload) return
    const fields = new FormData(form)
    const eventType = String(fields.get('event_type') ?? '').trim()
    if (!eventType || Array.from(eventType).length > 64) {
      setError({ text: '事件类型应为 1 到 64 个字符。' })
      return
    }
    const retained = fields.has('retained')
    const nextTags = tagsWithInput()
    const changes: Partial<EventMetadata> = {}
    if (eventType !== event.event_type) changes.event_type = eventType
    if (retained !== event.retained) changes.retained = retained
    if (JSON.stringify(nextTags) !== JSON.stringify(event.tags)) changes.tags = nextTags
    if (!Object.keys(changes).length) { onCancel(); return }

    pending.current = true
    setSaving(true)
    setError(null)
    try {
      const response = await postEventChange('/api/memoryhub/event-metadata', eventId, event, libraryId, { changes })
      if (response.ok) {
        onSave(await response.json())
      } else if (response.status === 409) {
        setError({ text: '事件已被更新。重新读取详情后可以继续编辑。', reload: true })
      } else if (response.status === 404) {
        setError({ text: '事件已不可用。', reload: true })
      } else if (response.status === 401 || response.status === 403) {
        setError({ text: '请重新登录 DSH 后再试。' })
      } else if (response.status === 400 || response.status === 413) {
        setError({ text: '请检查事件类型和标签。提交内容上限为 64 KiB。' })
      } else {
        setError({ text: '未能确认保存结果。请重新读取详情核对。', reload: true })
      }
    } catch {
      setError({ text: '未能确认保存结果。请重新读取详情核对。', reload: true })
    } finally {
      pending.current = false
      setSaving(false)
    }
  }

  return h('form', { 'aria-label': '编辑事件信息', style: detailStyles.section,
    onSubmit: submit => { submit.preventDefault(); void save(submit.currentTarget) } },
  h('fieldset', { disabled: saving || Boolean(error?.reload), style: detailStyles.editor },
    h('label', { style: detailStyles.field }, '事件类型',
      h('input', { name: 'event_type', list: 'memoryhub-event-types', defaultValue: event.event_type,
        required: true, autoFocus: true, style: timelineStyles.control })),
    h('datalist', { id: 'memoryhub-event-types' }, [...eventTypes].map(([value, label]) =>
      h('option', { key: value, value, label }))),
    h('div', null, '标签',
      tags.length > 0 && h('ul', { 'aria-label': '现有标签', style: detailStyles.tags }, tags.map((tag, index) =>
        h('li', { key: index, style: detailStyles.tag },
          h('span', { style: { whiteSpace: 'pre-wrap' } }, tag),
          detailButton('移除', { 'aria-label': `移除标签 ${tag}`,
            onClick: () => setTags(tags.filter((_, position) => position !== index)) })))),
      h('div', { style: detailStyles.actions },
        h('input', { 'aria-label': '新标签', placeholder: '输入标签', ref: tagInput, style: timelineStyles.control,
          onKeyDown: key => {
            if (key.key === 'Enter' && !key.nativeEvent.isComposing) { key.preventDefault(); addTag() }
          } }),
        detailButton('添加标签', { onClick: addTag }))),
    h('label', null, h('input', { name: 'retained', type: 'checkbox', defaultChecked: event.retained }), ' 标记保留')),
  error && h('p', { role: 'alert', style: detailStyles.text }, error.text),
  h('div', { style: detailStyles.actions },
    error?.reload
      ? detailButton('放弃草稿并重新读取', { onClick: onReload })
      : detailButton(saving ? '正在保存…' : '保存更改', { type: 'submit', disabled: saving }),
    detailButton('取消编辑', { disabled: saving, onClick: onCancel })))
}

function EventUsage({ eventId }: { eventId: string }) {
  const query = new URLSearchParams({ event_id: eventId })
  const { result, retry } = usePanelRead<UsagePage>(`/api/memoryhub/event-usage?${query}`, '暂时无法读取使用记录。')
  const page = result?.value
  const displayTime = (value: string) => new Date(value).toLocaleString('zh-CN')
  return h('section', { id: 'memoryhub-event-usage', 'aria-label': '使用记录', style: detailStyles.section },
    !result && h('p', { role: 'status' }, '正在读取使用记录…'),
    result?.error && h('div', { role: 'alert' }, result.error, ' ', detailButton('重试使用记录', { onClick: retry })),
    page && (page.recent.length === 0 ? h('p', { role: 'status' }, '暂无使用记录。') : h(React.Fragment, null,
      h('dl', { style: detailStyles.usageCounts }, [...usageLabels].flatMap(([kind, label]) => {
        const count = page.counts[kind] ?? 0
        const submitted = page.submitted_counts[kind] ?? 0
        return [h('dt', { key: kind + '-label' }, label), h('dd', { key: kind, style: { margin: 0 } },
          kind === 'user_view' || kind === 'checkpoint_reference' ? count : `${count} 次 · ${submitted} 次进入请求`)]
      })),
      h('h4', { style: detailStyles.heading }, '最近 20 条'),
      h('ol', { style: detailStyles.records }, page.recent.map((item, index) =>
        h('li', { key: index, style: detailStyles.record },
          h('strong', null, usageLabels.get(item.kind)), ' · ',
          h('time', { dateTime: item.observed_at }, displayTime(item.observed_at)),
          item.session_id && h('div', { style: timelineStyles.rowMeta }, `会话 ${item.session_id}`),
          item.submitted_at && item.kind !== 'checkpoint_reference' && h('div', { style: timelineStyles.rowMeta },
            '进入请求 ', h('time', { dateTime: item.submitted_at }, displayTime(item.submitted_at)))))))))
}

function EventVectorIndex({ eventId }: { eventId: string }) {
  const query = new URLSearchParams({ event_id: eventId })
  const { result, retry } = usePanelRead<VectorIndexStatus>(`/api/memoryhub/event-vector-index?${query}`,
    '暂时无法读取向量索引状态。')
  const status = result?.value
  const label = status && vectorIndexLabels.get(status.state)
  const stage = status?.failure_stage && vectorFailureLabels.get(status.failure_stage)
  return h('section', { 'aria-label': '向量索引状态', style: detailStyles.section },
    !result && h('p', { role: 'status', style: detailStyles.text }, '正在读取向量索引状态…'),
    result?.error && h('p', { role: 'alert', style: detailStyles.text }, result.error),
    label && h('p', { role: 'status', style: detailStyles.text }, stage ? `${label} · ${stage}` : label),
    result && detailButton('刷新索引状态', { onClick: retry }))
}

function ArchiveCorrectionPanel({ eventId, libraryId, event, onCancel, onMoved }: {
  eventId: string, libraryId: string, event: EventDetail, onCancel: () => void,
  onMoved: (eventId: string, libraryId: string, name: string) => void,
}) {
  const path = `/api/memoryhub/event-archive-destination?${eventQuery(eventId, libraryId)}`
  type Destination = { id: string, name: string, kind: 'project' | 'custom' | 'chat', preferred: boolean }
  const { result, retry } = usePanelRead<{ destinations: Destination[] }>(path, '暂时无法读取归档去向。')
  const [chosen, setChosen] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef(false)
  const choices = result?.value?.destinations ?? []
  const destination = choices.find(item => chosen ? item.id === chosen : item.preferred)
  const sealing = event.phase === 'open'
  const label = (item: Destination) => {
    const kind = { project: '项目库', custom: '自建库', chat: '闲聊库' }[item.kind]
    const duplicate = choices.some(other => other.id !== item.id && other.name === item.name)
    return item.name + ' · ' + kind + (duplicate ? ' · ' + item.id.slice(0, 8) : '')
      + (item.preferred && item.kind !== 'chat' ? '（会话绑定）' : '')
  }

  async function confirm() {
    if (!destination || pending.current) return
    pending.current = true
    setBusy(true)
    try {
      const response = await postEventChange('/api/memoryhub/event-archive-destination', eventId, event, libraryId,
        { library_id: destination.id, ...(sealing && { seal_current: true }) })
      if (response.ok) {
        const receipt = await response.json()
        if (receipt.event_id !== eventId || receipt.library_id !== destination.id) throw new Error('Invalid move receipt')
        onMoved(eventId, destination.id, destination.name)
      } else {
        setError(response.status === 409 ? '事件已变化或暂时无法移动，请返回时间线后重新打开。'
          : '未能确认移动结果，请在时间线核对两个库。')
      }
    } catch { setError('未能确认移动结果，请在时间线核对两个库。') }
    finally { pending.current = false; setBusy(false) }
  }

  return h('section', { 'aria-label': '更正归档库', style: detailStyles.section },
    !result && h('p', { role: 'status' }, '正在核对可移动到的记忆库…'),
    result?.error && h('p', { role: 'alert' }, result.status === 409
      ? '此事件当前无法跨库移动。请检查来源会话，或稍后重试。' : result.error),
    result?.value && !choices.length && h('p', { role: 'status' }, '暂无可用目标库。请先创建项目库或自建库，或等旧索引清理完成。'),
    choices.length > 0 && h('label', { style: detailStyles.field }, '移动到',
      h('select', { 'aria-label': '目标记忆库', value: destination?.id ?? '', disabled: busy || !!error,
        style: { ...timelineStyles.control, width: '100%' }, onChange: event => setChosen(event.target.value) },
        !destination && h('option', { value: '', disabled: true }, '请选择记忆库'),
        choices.map(item => h('option', { key: item.id, value: item.id }, label(item))))),
    destination && h('p', null, sealing ? '将结束当前事件，按现有摘要封存并移至 ' : '将整个事件移至 ',
      h('strong', null, label(destination)), '。原文和检索词会一起移动，原库不再显示。会话绑定和事件类型保持不变。'),
    destination && sealing && h('p', { style: timelineStyles.rowMeta }, '下一轮会单独归档，不再续写此事件。'),
    error && h('p', { role: 'alert' }, error),
    h('div', { style: detailStyles.actions },
      detailButton('取消', { autoFocus: true, disabled: busy, onClick: onCancel }),
      destination && detailButton(busy ? '正在移动…' : sealing ? '确认封存并移动' : '确认移动',
        { disabled: busy || Boolean(error), onClick: confirm }),
      result?.error && detailButton('重试', { onClick: retry })))
}

/** Keep the confirmed revision frozen while a newer turn can still arrive. */
function ArchiveEventControl({ libraryId, sessionId, eventId, revision, onReload }) {
  const params = new URLSearchParams({ library_id: libraryId })
  params.set(sessionId ? 'session_id' : 'event_id', sessionId || eventId)
  const path = '/api/memoryhub/archive-event?' + params
  const [row, setRow] = React.useState(null)
  const [confirm, setConfirm] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [refresh, setRefresh] = React.useState(0)
  const sending = React.useRef(false)
  React.useEffect(() => {
    if (busy || confirm) return
    const controller = new AbortController()
    let timer
    async function read() {
      try {
        const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
        if (!response.ok) throw new Error()
        const value = await response.json()
        if (controller.signal.aborted) return
        setRow(value)
        if (eventId && value.phase === 'sealed' && value.vector !== 'pending') return
      } catch {
        if (controller.signal.aborted) return
        setRow({ error: true })
      }
      timer = setTimeout(read, 3500)
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [path, busy, confirm, refresh])

  async function seal() {
    if (!confirm || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const response = await fetch(path, { credentials: 'same-origin', method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_current_event_id: confirm.event_id, expected_updated_at: confirm.updated_at }) })
      const value = await response.json()
      if (response.ok && value.phase === 'sealed' && value.event_id === confirm.event_id) {
        setMessage('已封存「' + confirm.title + '」')
        onReload?.()
      } else if (response.status === 409) {
        setMessage(value.state === 'pending' ? '请等本轮结束并完成归档后再封存。' : '事件状态已变化，请重新核对。')
      } else throw new Error()
    } catch { setMessage('未收到封存确认，请核对最新状态。') }
    finally {
      sending.current = false
      setBusy(false); setConfirm(null); setRow(null); setRefresh(n => n + 1)
    }
  }
  const current = confirm ?? row
  const stale = eventId && current?.updated_at && current.updated_at !== revision
  const button = (label, action, primary = false) => h('button', { type: 'button', disabled: busy,
    onClick: action, className: primary ? 'aster-bind' : undefined, style: eventId ? timelineStyles.control : undefined }, label)
  return h('div', { style: { display: 'grid', gap: 6, overflowWrap: 'anywhere' } },
    message && h('small', { role: 'status' }, message),
    current?.error && h('small', null, '暂时无法核对事件状态。'),
    sessionId && current?.written_at && h('small', null, '最近写入 · ' +
      new Date(current.written_at).toLocaleString('zh-CN') + ' · 位置 ' + current.last_end_seq),
    sessionId && current?.title && h('div', null, current.library_name + ' · ' + current.title),
    stale ? button('事件已变化，刷新详情', onReload)
      : current?.phase === 'sealed' ? h('small', null, '已封存 · ' + (vectorIndexLabels.get(current.vector) ?? '索引状态未知'))
      : current?.phase === 'open' && (confirm ? h(React.Fragment, null,
        h('span', null, '按当前摘要封存「' + confirm.title + '」？摘要将只读，下轮将创建新事件。'),
        h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
          button('取消', () => setConfirm(null)), button(busy ? '封存中…' : '确认封存', seal, true)))
      : current.can_close ? button('封存事件', () => { setMessage(''); setConfirm(current) })
      : h('small', null, '暂不可封存，请核对来源会话和待处理轮次。')))
}

function EventDetails({ eventId, libraryId, fromChat, projectInsights, onSaved, onDeleted, onMoved }: {
  eventId: string, libraryId?: string, fromChat?: boolean, projectInsights: boolean, onSaved: () => void, onDeleted: (id: string) => void,
  onMoved: (eventId: string, libraryId: string, name: string) => void,
}) {
  const [viewId] = React.useState(() => crypto.randomUUID())
  const query = eventQuery(eventId, libraryId)
  if (projectInsights) query.set('view_id', viewId)
  const { result, retry } = usePanelRead<EventDetail>(`/api/memoryhub/event-detail?${query}`, '暂时无法读取事件详情。')
  const [sources, setSources] = React.useState(false)
  const [usage, setUsage] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const [savedEvent, setSavedEvent] = React.useState(null as EventDetail | null)
  const [notice, setNotice] = React.useState('')
  const [actionError, setActionError] = React.useState('')
  const [confirmation, setConfirmation] = React.useState(null as 'release' | 'delete' | null)
  const [correcting, setCorrecting] = React.useState(false)
  const [pendingAction, setPendingAction] = React.useState(null as EventAction | null)
  const actionPending = React.useRef(false)
  const event = savedEvent ?? result?.value
  const summary = event?.summary
  const updating = pendingAction !== null

  function saved(value: EventDetail, message = '已保存') {
    setSavedEvent(value)
    setEditing(false)
    setNotice(message)
    onSaved()
  }

  function reload() {
    setEditing(false)
    setSavedEvent(null)
    setNotice('')
    retry()
    onSaved()
  }

  async function changeEvent(action: EventAction) {
    if (!event || actionPending.current) return
    actionPending.current = true
    setConfirmation(null)
    setPendingAction(action)
    setNotice('')
    setActionError('')
    const deleting = action === 'delete'
    try {
      const response = deleting
        ? await postEventChange('/api/memoryhub/event-delete', eventId, event, libraryId)
        : await postEventChange('/api/memoryhub/event-lifecycle', eventId, event, libraryId, { action })
      if (deleting && response.status === 204) {
        onDeleted(eventId)
        return
      }
      if (!deleting && response.ok) {
        saved(await response.json(), action === 'release' ? '已退出使用' : '已恢复使用')
        return
      }
      if (response.status === 401 || response.status === 403) {
        setActionError('请重新登录 DSH 后再试。')
        return
      }
      const error = response.status === 409 ? '事件状态或内容已变化。请查看重新读取的详情。'
        : response.status === 404 ? '事件已不可用。'
          : '未能确认操作结果。请以重新读取的状态为准。'
      setActionError(error)
      reload()
    } catch {
      setActionError('未能确认操作结果。请以重新读取的状态为准。')
      reload()
    } finally {
      actionPending.current = false
      setPendingAction(null)
    }
  }

  function requestRelease() {
    if (event?.phase === 'open') setConfirmation('release')
    else void changeEvent('release')
  }

  function confirmationPanel(action: 'release' | 'delete') {
    const deleting = action === 'delete'
    const label = deleting ? '确认删除事件' : '确认退出使用'
    return h('section', { 'aria-label': label, style: detailStyles.section },
      h('p', { style: detailStyles.text }, deleting
        ? '将永久删除此事件、摘要、Asterism 保存的归档原文、检索资料和依赖该事件的操作正文。DSH 原始会话和无正文审计记录仍会保留。'
        : '退出会解除此进行中事件与当前会话归档的关联。恢复使用只会恢复有效状态。'),
      deleting && event?.phase === 'open' && h('p', { style: detailStyles.text },
        '删除进行中的事件也会解除当前会话的归档关联。'),
      h('div', { style: detailStyles.actions },
        detailButton('取消', { autoFocus: true, onClick: () => setConfirmation(null) }),
        detailButton(label, { ...(deleting && { style: { ...timelineStyles.control, ...detailStyles.destructive } }),
          onClick: () => { void changeEvent(action) } })))
  }

  return h('div', { style: detailStyles.body },
    !result && h('p', { role: 'status' }, '正在读取事件详情…'),
    result?.error && h('div', { role: 'alert' }, result.error, ' ', detailButton('重试详情', { onClick: retry })),
    actionError && h('p', { role: 'alert', style: detailStyles.text }, actionError),
    event && h(React.Fragment, null,
      h('h3', { style: detailStyles.title }, event.title),
      h('p', { style: timelineStyles.rowMeta }, [
        eventTypes.get(event.event_type) ?? event.event_type, event.phase === 'sealed' ? '已封存' : '进行中',
        event.status === 'released' ? '已退出使用' : '有效', event.retained ? '已标记保留' : null, ...event.tags,
      ].filter(Boolean).join(' · ')),
      editing ? h(EventMetadataEditor, { eventId, libraryId, event, onSave: saved, onCancel: () => setEditing(false),
        onReload: reload })
        : correcting && libraryId ? h(ArchiveCorrectionPanel, { eventId, libraryId, event, onMoved,
          onCancel: () => { setCorrecting(false); reload() } })
          : confirmation ? confirmationPanel(confirmation)
          : h('div', { style: detailStyles.actions },
            detailButton('编辑事件信息', { disabled: updating, onClick: () => {
              setNotice('')
              setActionError('')
              setEditing(true)
            } }),
            event.status === 'released'
              ? detailButton('恢复使用', { disabled: updating, onClick: () => { void changeEvent('reactivate') } })
              : detailButton('退出使用', { disabled: updating, onClick: requestRelease }),
            libraryId && (fromChat || event.phase === 'sealed') && detailButton(
              fromChat ? event.phase === 'open' ? '封存并移动' : '移动到其他库' : '更正归档库', { disabled: updating, onClick: () => {
              setNotice('')
              setActionError('')
              setCorrecting(true)
            } }),
            detailButton('删除事件', { disabled: updating, onClick: () => {
              setNotice('')
              setActionError('')
              setConfirmation('delete')
            } }),
            updating && h('span', { role: 'status' }, pendingAction === 'delete' ? '正在删除…' : '正在更新…'),
            notice && h('span', { role: 'status' }, notice)),
      managementOnly && libraryId && !editing && !correcting && !confirmation && !updating && event.status === 'active'
        && h(ArchiveEventControl, { libraryId, eventId, revision: event.updated_at, onReload: reload }),
      projectInsights && h(EventVectorIndex, { eventId }),
      h('section', { 'aria-label': '封存摘要', style: detailStyles.section },
        h('h4', { style: detailStyles.heading }, '封存摘要'),
        summary ? h(React.Fragment, null,
          h('strong', null, '目标'), h('p', { style: detailStyles.text }, summary.goal),
          summaryGroups.map(([key, label]) => summary[key].length > 0 && h('div', { key },
            h('strong', null, label),
            h('ul', { style: detailStyles.points }, summary[key].map((item, index) =>
              h('li', { key: index, style: detailStyles.text }, item))))),
          h('strong', null, `结果 · ${outcomes.get(summary.outcome)}`),
          summary.outcome_detail && h('p', { style: detailStyles.text }, summary.outcome_detail))
          : h('p', { style: timelineStyles.rowMeta }, '事件尚未封存，目前没有正式摘要。')),
      detailButton(sources ? '收起归档原文' : '展开归档原文', {
        'aria-expanded': sources, 'aria-controls': 'memoryhub-event-sources', onClick: () => setSources(!sources),
      }),
      sources && h(EventSources, { eventId, libraryId }),
      projectInsights && detailButton(usage ? '收起使用记录' : '展开使用记录', {
        'aria-expanded': usage, 'aria-controls': 'memoryhub-event-usage', onClick: () => setUsage(!usage),
      }),
      projectInsights && usage && h(EventUsage, { eventId })))
}

const detailStyles = {
  body: { padding: '0 18px 16px', overflowY: 'auto', minHeight: 0, overflowWrap: 'anywhere' },
  title: { margin: '4px 0 6px', fontSize: 17 },
  section: { borderTop: '1px solid var(--dsw-alias-border-l3,#dce6e1)', margin: '12px 0', paddingTop: 8 },
  heading: { margin: '0 0 8px', fontSize: 14 },
  points: { margin: '3px 0 8px', paddingLeft: 20 },
  text: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0 8px' },
  records: { listStyle: 'none', margin: 0, padding: 0 },
  record: { background: 'var(--dsw-alias-bg-base,#f0f6f2)', borderRadius: 8, padding: 10, margin: '6px 0' },
  pager: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 8 },
  editor: { display: 'grid', gap: 10, border: 0, margin: '0 0 8px', padding: 0, minWidth: 0 },
  field: { display: 'grid', gap: 4 },
  tags: { listStyle: 'none', display: 'grid', gap: 4, margin: '4px 0 6px', padding: 0 },
  tag: { display: 'flex', alignItems: 'center', gap: 8 },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  usageCounts: { display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 10px', margin: '4px 0 12px' },
  destructive: { background: '#9a3227', borderColor: '#9a3227', color: '#fff' },
}
