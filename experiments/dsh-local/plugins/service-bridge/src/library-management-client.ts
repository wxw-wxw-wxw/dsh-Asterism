// Desktop only. The host resolves all source logs and performs one confirmed turn per request.
function LibraryManagement({ library, onDeleted, onImported }) {
  const [view, setView] = React.useState('')
  const [impact, setImpact] = React.useState(null)
  const [replacement, setReplacement] = React.useState('')
  const [confirmation, setConfirmation] = React.useState('')
  const [sessions, setSessions] = React.useState([])
  const [source, setSource] = React.useState('')
  const [plan, setPlan] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const active = React.useRef(null)
  const stop = React.useRef(false)
  React.useEffect(() => () => { stop.current = true; active.current?.abort() }, [])

  async function command(action, fields = {}) {
    const result = await fetch('/api/memoryhub/library-management', { method: 'POST', credentials: 'same-origin',
      signal: active.current.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, library_id: library.id, ...fields }) })
    const value = await result.json()
    if (!result.ok) {
      const messages = { changed: '范围或资料已变化，请重新预览。', pending: '会话正在处理、待重试或无法确认归档进度，请检查会话后重试。',
        analysis: '本轮模型分析失败。请重新预览后再试，重试可能产生费用。' }
      throw new Error(messages[value.state] || '无法确认结果，请刷新库详情并重新预览。')
    }
    return value
  }
  async function perform(label, work) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    stop.current = false
    setBusy(label); setError(''); setNotice('')
    try { await work() }
    catch (e) {
      if (!controller.signal.aborted) setError(e instanceof TypeError || e instanceof SyntaxError
        ? '连接中断，请刷新库详情并重新预览。' : e.message)
    } finally { active.current = null; setBusy('') }
  }
  function reset(next) {
    setView(next); setConfirmation(''); setReplacement(''); setImpact(null)
    setSessions([]); setSource(''); setPlan(null); setError(''); setNotice('')
  }
  function previewDelete() {
    reset('delete')
    void perform('核对影响范围…', async () => {
      const row = await command('impact')
      if (row.name !== library.name || row.library_id !== library.id) throw new Error('库名已变，请刷新库详情。')
      setImpact(row)
    })
  }
  function remove() {
    void perform('正在删除…', async () => {
      const result = await command('delete', { preview: impact.preview, confirm_name: confirmation, replacement_id: replacement || null })
      if (result.deleted !== library.id) throw new Error('请刷新后核对删除结果。')
      document.dispatchEvent(new CustomEvent('asterism-library-deleted', { detail: library.id }))
      onDeleted(result.replacement_id)
    })
  }
  function history() {
    reset('history')
    void perform('读取本机会话…', async () => setSessions((await command('sessions')).sessions))
  }
  function previewHistory() {
    setPlan(null)
    void perform('核对轮次…', async () => {
      const result = await command('preview', { session_id: source })
      if (result.name !== library.name) throw new Error('库名已变，请刷新库详情。')
      setPlan(result)
    })
  }
  function save() {
    void perform('正在补录…', async () => {
      let done = 0
      try {
        for (const ticket of plan.ready) {
          if (stop.current) break
          setBusy('正在补录 ' + (done + 1) + ' / ' + plan.ready.length)
          const result = await command('import', { session_id: source, ...ticket })
          if (result.imported !== ticket.end) throw new Error('请重新预览以核对结果。')
          done++
        }
      } finally {
        setPlan(null)
        setNotice('已确认新增 ' + done + ' 个封存事件。' + (done < plan.ready.length ? '可重新预览剩余轮次。' : ''))
        if (done) onImported()
      }
    })
  }
  const button = (label, onClick, disabled = false, danger = false) => detailButton(label, {
    onClick, disabled: disabled || !!busy, style: { ...timelineStyles.control, ...(danger && { color: '#ffafa9' }) } })
  const line = (...items) => h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } }, ...items)
  const select = (title, value, change, items) => h('select', { 'aria-label': title, disabled: !!busy,
    style: { ...timelineStyles.control, width: '100%', minWidth: 0 }, value, onChange: e => change(e.target.value) },
    h('option', { value: '' }, title), items.map(row => h('option', { key: row.id, value: row.id },
      (row.name || row.title || '未命名会话') + (row.workspace ? ' · ' + row.workspace : '') + ' · ' + row.id.replace(/^session-/, '').slice(0, 8))))
  const stats = plan?.stats
  const bound = impact?.sessions.length
  return h('div', { className: 'aster-manage', style: { display: 'grid', gap: 10, minWidth: 0 } },
    !view && line(button('补录历史会话', history), library.kind !== 'chat' && button('删除记忆库', previewDelete, false, true)),
    view && h('header', null, h('strong', null, view === 'history' ? '补录到「' + library.name + '」' : '删除影响预览'),
      button('取消', () => reset(''))),
    view === 'delete' && impact && h(React.Fragment, null,
      h('p', null, '永久删除 ', impact.event_count, ' 个事件（进行中 ', impact.open_count, ' 个）和 ', impact.record_count,
        ' 条原文，清除 ', impact.selections, ' 次选库记录，涉及 ', impact.vector_jobs, ' 项向量任务。向量后台清理。'),
      h('p', null, '保留 DSH 会话、其他库中的事件和防止重复补录的来源位置。此操作无法撤销。'),
      impact.protected ? h('small', { role: 'alert' }, '该库关联历史维护审计，暂不能删除。') : h(React.Fragment, null,
        !!bound && h('p', null, bound, ' 个绑定会话将改由所选库接收后续归档，旧事件不会迁移。'),
        !!bound && select('选择接管库', replacement, setReplacement, impact.targets),
        !!bound && !impact.targets.length && h('small', { role: 'alert' }, '没有兼容的库。请先在新会话中创建独立库。'),
        h('label', null, '输入完整库名「', impact.name, '」确认删除'),
        h('input', { 'aria-label': '确认删除库名', autoComplete: 'off', disabled: !!busy, value: confirmation,
          style: { ...timelineStyles.control, minWidth: 0 }, onChange: e => setConfirmation(e.target.value) }),
        line(button('确认永久删除', remove, confirmation !== impact.name || !!bound && !replacement, true)))),
    view === 'history' && h(React.Fragment, null,
      select('选择本机会话', source, id => { setSource(id); setPlan(null); setError(''); setNotice('') }, sessions),
      !busy && !sessions.length && !error && h('p', null, '没有可用的本机会话。'),
      source && h('small', null, source),
      line(button('预览补录', previewHistory, !source)),
      stats && h(React.Fragment, null,
        h('p', null, '完整轮次 ', stats.complete, ' · 可补录 ', plan.ready.length, ' · 已归档 ', stats.duplicate,
          ' · 已删除 ', stats.deleted, ' · 冲突 ', stats.conflict, ' · 待归档 ', stats.pending,
          ' · 已排除 ', stats.skipped, ' · 缺少模型或超限 ', stats.unavailable, stats.unfinished ? ' · 已跳过未结束轮次' : ''),
        h('p', null, '逐轮独立封存，保留原始时间和全文，当前会话绑定不变。跳过 Me、Knowledge 相关轮次及无用户输入的轮次。'),
        !!plan.ready.length && h('p', null, '将向原会话所用模型发送约 ', contentSize(stats.bytes),
          ' 分析材料，最多调用 ', plan.ready.length, ' 次。按模型实际用量计费。长工具结果会精简，另有 ', stats.compact, ' 轮精简对话副本。'),
        !!plan.ready.length && line(button('确认补录', save),
          busy.startsWith('正在补录') && detailButton('本轮后停止', { onClick: () => { stop.current = true } })))),
    (busy || notice) && h('small', { role: 'status' }, busy || notice),
    error && h('small', { role: 'alert' }, error))
}
