// Update mounted pickers by identity, without resetting the current draft or changing its scope.
function useLibraryRename(update) {
  React.useEffect(() => {
    if (typeof document === 'undefined' || !document.addEventListener) return
    const listener = event => update(event.detail)
    document.addEventListener('asterism-library-renamed', listener)
    return () => document.removeEventListener('asterism-library-renamed', listener)
  }, [])
}

function contentSize(bytes: number) {
  let value = bytes, unit = 0
  while (value >= 1024 && unit < 4) { value /= 1024; unit++ }
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
}

const overviewStyles = `
  .aster-overview {padding:18px;display:grid;gap:16px;overflow-wrap:anywhere}
  .aster-overview header,.aster-overview footer,.aster-overview form,.aster-session-line {display:flex;align-items:center;gap:8px}
  .aster-overview header,.aster-overview footer,.aster-session-line {justify-content:space-between}
  .aster-overview h3,.aster-overview p {margin:0}
  .aster-overview h3 {font-size:16px;line-height:1.4}
  .aster-overview small,.aster-overview p {color:var(--sub);font-size:12px}
  .aster-overview button {flex-shrink:0;font-size:12px}
  .aster-overview .aster-save-name {background:#bfd2ff;color:#101932;border:0}
  .aster-overview form input {min-width:0;flex:1}
  .aster-overview dl {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(135px,100%),1fr));gap:8px;margin:0}
  .aster-overview dl div {border:1px solid var(--line);border-radius:12px;padding:12px;background:#a9c5ff0a}
  .aster-overview dt {color:var(--sub);font-size:12px}
  .aster-overview dd {font-size:21px;font-weight:600;letter-spacing:-.02em;margin:4px 0 0;font-variant-numeric:tabular-nums}
  .aster-overview .aster-session-line {border-top:1px solid var(--line);padding:11px 0}
  .aster-session-line small {display:block}
  .aster-session-line code {font-size:11px;color:var(--sub);user-select:text}
  .aster-overview [role=alert] {color:#ffc3a2}
`

function LibraryOverviewPanel({ libraryId, catalogName, onRenamed, onSession, onDeleted, onImported }) {
  const [offset, setOffset] = React.useState(0)
  const [draft, setDraft] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const saving = React.useRef(false)
  const path = '/api/memoryhub/library-overview?library_id=' + libraryId
  const { result, retry, refresh } = usePanelRead<any>(path + '&offset=' + offset, '暂时无法读取记忆库详情。')
  const data = result?.value
  const library = data?.library
  // A conflict or lost acknowledgement can leave the catalog behind the database.
  // Only reconcile from a fresh read, never from the draft or a different library.
  React.useEffect(() => {
    if (library?.id === libraryId && library.name !== catalogName) onRenamed(library)
  }, [library])
  const name = draft?.trim() ?? ''
  const invalid = !name || name === library?.name || Array.from(name).length > 255 || /[\x00-\x1f\x7f]/.test(name)
  const button = (text, onClick, disabled = false) => detailButton(text, { disabled: disabled || busy, onClick })
  function cancel() { setDraft(null); setError('') }
  async function save(event) {
    event.preventDefault()
    if (!library || invalid || saving.current) return
    saving.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      const response = await fetch(path, { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, expected_name: library.name }) })
      if (response.status === 400) { setError('名称应为 1 至 255 个字符，不能包含控制字符。'); return }
      if (response.status === 409) {
        setError('库名已变化。请核对最新名称后再修改。')
      } else {
        if (!response.ok) throw new Error()
        const saved = (await response.json()).library
        if (saved.id !== libraryId || saved.name !== name) throw new Error()
        onRenamed(saved)
        setNotice('库名已更新')
      }
    } catch {
      setError('未收到保存确认，请核对最新名称。')
    } finally {
      saving.current = false
      setBusy(false)
      setDraft(null); retry()
    }
  }
  const metrics = data && [['事件总数', data.event_count], ['已归档轮次', data.turn_count],
    ['原文记录', data.record_count], ['内容估算', contentSize(data.estimated_content_bytes)]]
  return h('section', { className: 'aster-overview', 'aria-label': '记忆库详情' },
    h('style', null, overviewStyles),
    !result && h('small', { role: 'status' }, '正在读取库详情…'),
    result?.error && h('div', { role: 'alert' }, result.error, ' ', button('重新读取', retry)),
    notice && h('small', { role: 'status' }, notice),
    error && h('small', { role: 'alert' }, error),
    data && h(React.Fragment, null,
      h('header', null, h('div', null, h('h3', null, library.name),
        h('small', { title: libraryId }, ({ chat: '闲聊库', project: '项目库', custom: '自建库' })[library.kind],
          ' · ', libraryId.slice(0, 8))),
        library.kind !== 'chat' && draft === null && button('重命名', () => { setNotice(''); setError(''); setDraft(library.name) })),
      draft !== null && h('form', { onSubmit: save, onKeyDown: e => {
        if (e.key === 'Escape') { e.stopPropagation(); if (!busy) cancel() }
      } },
        h('input', { autoFocus: true, 'aria-label': '记忆库新名称', value: draft, disabled: busy,
          style: timelineStyles.control, onChange: e => setDraft(e.target.value) }),
        button('取消', cancel),
        h('button', { type: 'submit', disabled: invalid || busy, className: 'aster-save-name',
          style: { ...timelineStyles.control, color: '#101932', background: '#bfd2ff' } }, busy ? '保存中…' : '保存')),
      h('dl', null, metrics.map(([label, value]) => h('div', { key: label },
        h('dt', null, label), h('dd', null, value.toLocaleString('zh-CN'))))),
      h('div', null, h('p', null, '进行中 ', data.open_count, ' · 已封存 ', data.sealed_count,
        ' · 其中已退出使用 ', data.released_count),
        h('p', { title: data.estimated_content_bytes + ' B' }, '估算包含原文、来源头和摘要，不含索引、数据库文件开销和 DSH 日志。')),
      managementOnly && draft === null && h(LibraryManagement, { library, onDeleted, onImported: () => { refresh(); onImported() } }),
      h('div', null, h('header', null, h('strong', null, '关联会话 · ', data.session_count),
        workspaceAction('refresh', '刷新库详情', () => { setNotice(''); setError(''); retry() }, true,
          { disabled: busy || draft !== null })),
        !data.sessions.length && h('p', null, offset ? '这一页已没有会话。' : '暂无关联会话。'),
        data.sessions.map(item => h('div', { className: 'aster-session-line', key: item.session_id },
          h('div', null, item.title && h('strong', null, item.title),
            h('small', null, item.bound ? item.has_records ? '当前绑定 · 有归档' : '当前绑定 · 暂无归档' : '历史来源 · 未绑定',
              !item.available && ' · 本机不可用'),
            h('code', null, item.session_id)),
          item.available && button('打开', () => onSession(item.session_id))))),
      (offset > 0 || data.next_offset !== null) && h('footer', null,
        button('上一页', () => setOffset(Math.max(0, offset - 10)), !offset || draft !== null),
        h('small', null, '第 ', offset / 10 + 1, ' 页'),
        button('下一页', () => setOffset(data.next_offset), data.next_offset === null || draft !== null))))
}
