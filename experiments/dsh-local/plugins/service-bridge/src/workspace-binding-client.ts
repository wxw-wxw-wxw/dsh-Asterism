type SelectableLibrary = { id: string, name: string, kind: 'project' | 'custom', workspace_default?: boolean }
const sessionLibrariesPath = '/api/memoryhub/session-libraries'
const bindingUrl = (id: string) => '/api/memoryhub/session-binding?' + new URLSearchParams({ session_id: id })

async function workspaceRequest(id: string, signal?: AbortSignal, choice?: object) {
  const response = await fetch(bindingUrl(id), { credentials: 'same-origin', cache: 'no-store', signal,
    ...(choice && { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) }) })
  const body = await response.json().catch(() => null)
  if (!body && !response.ok) return { response, body: { state: 'invalid-response' } }
  if (!body) throw new Error('Missing binding')
  if (response.ok && (body.session_id !== id || typeof body.library?.name !== 'string')) throw new Error('Invalid binding')
  return { response, body }
}

function bindingMessage(status: number, state: string) {
  if (status === 401 || status === 403) return 'DSH 登录已失效，请重新登录。'
  if (state === 'workspace-unavailable') return '工作区目录不可用，请恢复目录或在 DSH 重新选择工作区。'
  if (state === 'session-unavailable') return 'DSH 暂时无法读取会话，请重新打开该会话。'
  if (state === 'binding-conflict') return '会话绑定与工作区不匹配，请核对工作区。'
  if (state === 'invalid-query') return '会话标识未被识别，请完全退出并重启 DSH。'
  if (state === 'library-unavailable') return '所选记忆库不可用，请重新选择。'
  return serviceMessages.get(state) ?? '暂时无法连接本地记忆服务。'
}

function useWorkspaceBinding(sessionId: string) {
  const [library, setLibrary] = React.useState(null as SelectableLibrary | null)
  const [failure, setFailure] = React.useState('')
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    const signal = controller.signal
    let timer: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    function failed(status: number, state: string) {
      if (signal.aborted) return
      const transient = status === 0 || state === 'session-unavailable'
        || status >= 500 && ['starting', 'unavailable', 'timeout', 'invalid-response'].includes(state)
      if (transient && retries < (state === 'starting' ? 30 : 3)) {
        timer = setTimeout(load, state === 'starting' ? 600 : 500 * 2 ** retries)
        retries++
      } else setFailure(bindingMessage(status, state))
    }
    async function load() {
      try {
        let { response, body } = await workspaceRequest(sessionId, signal)
        if (signal.aborted) return
        if (body.state === 'session-excluded') return
        if (response.status === 404 && body.state === 'unbound') {
          if (!body.can_auto_bind) return
          // A lost PUT response is retried by first checking the stored binding.
          // The request contains no past turns, only the workspace choice.
          ;({ response, body } = await workspaceRequest(sessionId, signal, { workspace_default: true }))
        }
        if (!response.ok) return failed(response.status, body.state)
        if (!signal.aborted) setLibrary(body.library)
      } catch { failed(0, 'unavailable') }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, attempt])
  return { library, setLibrary, failure, retry() {
    setFailure(''); setLibrary(null); setAttempt(attempt + 1)
  } }
}

// The composer may be centered, docked or scrolled. Anchor to its own conversation
// so a sidebar resize never moves the picker into a different session.
function usePickerPosition() {
  const anchor = React.useRef(null)
  const marker = React.useRef(null)
  React.useLayoutEffect(() => {
    const root = anchor.current as HTMLElement
    const area = marker.current?.closest('[data-conversation-content]')
    if (!area) return
    const measure = () => {
      const box = area.getBoundingClientRect()
      root.hidden = !box.width || !box.height
      root.style.left = box.left + (box.width < 900 ? 7 : 12) + 'px'
      root.style.top = box.top + 10 + 'px'
      root.style.setProperty('--picker-width', Math.max(0, box.width - 24) + 'px')
      root.style.setProperty('--picker-height', Math.max(0, box.height - 64) + 'px')
    }
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    window.addEventListener('resize', measure)
    measure()
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [])
  return { anchor, marker }
}

const pickerStyles = `
.aster-workspace {position:fixed;left:calc(var(--dsh-windows-sidebar-width,0px) + 12px);top:calc(var(--dsh-frame-top-clearance,0px) + 58px);
  z-index:11;pointer-events:auto;-webkit-app-region:no-drag;font:13px/1.5 system-ui;color:var(--dsw-alias-label-primary,#333);
  --line:var(--dsw-alias-border-l3,#8884);--surface:var(--dsw-alias-bg-layer-2,#fff);--hint:var(--dsw-alias-label-secondary,#747987)}
.aster-workspace button,.aster-workspace select,.aster-workspace input {box-sizing:border-box;font:inherit;
  color:inherit;background:var(--dsw-alias-interactive-bg-hover,#8881);border:1px solid var(--line);border-radius:8px;padding:6px 10px}
.aster-workspace button,.aster-workspace select {cursor:pointer}
.aster-workspace button:disabled {cursor:default;opacity:.52}
.aster-workspace button:not(:disabled):hover {filter:brightness(1.1);border-color:var(--hint)}
.aster-workspace .aster-orbit-key {display:grid;place-items:center;width:34px;height:34px;padding:0;border-radius:11px;
  color:var(--dsw-alias-label-secondary,#656981);background:var(--surface)}
.aster-workspace .aster-orbit-key:hover,.aster-workspace .aster-orbit-key[aria-expanded=true] {color:#86a4f3;background:#789bff20}
.aster-workspace .aster-picker {position:absolute;top:41px;left:0;display:grid;gap:12px;box-sizing:border-box;
  width:min(316px,var(--picker-width,85vw));max-height:var(--picker-height,70vh);overflow:auto;overflow-wrap:anywhere;
  padding:16px;border-radius:15px;border:1px solid var(--line);background:var(--surface);box-shadow:0 12px 42px #0003}
.aster-picker > * {min-width:0}
.aster-workspace .aster-picker[hidden] {display:none}
.aster-picker .aster-prompt {border-top:1px solid var(--line);padding-top:8px}
.aster-picker .aster-prompt label {width:100%}
.aster-picker .aster-prompt select {margin-top:6px}
.aster-picker header,.aster-picker footer {display:flex;gap:8px;align-items:center;justify-content:space-between}
.aster-picker header strong {font-size:14px}
.aster-picker header button {padding:0;width:24px;height:24px;border:0;background:transparent}
.aster-picker select,.aster-picker input {width:100%;background:var(--surface)}
.aster-picker .aster-bind {background:#4465b7;border-color:transparent;color:white;font-weight:550}
.aster-picker small {font:inherit;color:var(--hint);font-size:12px}
.aster-picker [role=alert] {color:var(--dsw-alias-label-red,#db695c)}
.aster-picker .aster-me-access {border-top:1px solid var(--line);padding-top:12px;display:grid;gap:6px}
.aster-picker .aster-me-access button {color:inherit;font:inherit;padding:6px 10px}
.aster-picker .aster-archive {border-top:1px solid var(--line);padding-top:10px;display:grid;gap:6px}
.aster-archive [data-paused=true] {color:var(--dsw-alias-label-orange,#c68a3d)}
.aster-archive footer {justify-content:flex-end;flex-wrap:wrap}
`

const archiveIssues = {
  analysis: '模型请求失败或摘要格式无效。请检查模型连接和余额后重试。',
  interrupted: '上次分析中断，无法确认模型是否已计费。',
  oversize: '分析输入过长。可省略长消息中段，并标出省略位置。原文完整保留。',
  'too-large': '精简后仍超限，已停止重试。请保留暂存，等待人工核对。',
  conflict: '原事件或绑定已变化。重试会读取最新状态，重新判断归属。',
  'receipt-conflict': '收据与当前库不一致。请核对事件是否已移到其他库，暂不重复归档。',
  rejected: '服务拒绝了本轮数据，请核对暂存和服务版本。',
  corrupt: '本地暂存无法校验，请保留文件并核对。',
  'no-model': '此轮缺少模型记录，无法自动补选模型。',
  unavailable: '暂时无法核对归档记录，恢复连接后自动检查。',
  write: '写入失败。已保存摘要，后台将自动补写。',
  uncertain: '未收到写入确认。后台将先核对收据，再决定是否补写。',
  scope: '采集不可用或绑定已变更，请核对会话记忆库。',
}

function ArchiveProgress({ sessionId, libraryId }) {
  const path = '/api/memoryhub/archive-status?' + new URLSearchParams({ session_id: sessionId, library_id: libraryId })
  const [status, setStatus] = React.useState(null)
  const [confirmation, setConfirmation] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const sending = React.useRef(false)
  React.useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    let timer
    async function poll() {
      try {
        const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error()
        const result = await response.json()
        if (!controller.signal.aborted) setStatus(result)
      } catch {
        if (!controller.signal.aborted) setStatus({ phase: 'unavailable' })
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [path, busy])

  async function retry() {
    if (sending.current || !status?.retryId) return
    sending.current = true
    setBusy(true); setNotice(''); setConfirmation('')
    try {
      const response = await fetch(path, { credentials: 'same-origin', method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retryId: status.retryId }) })
      if (response.ok) setStatus(await response.json())
      else setNotice('归档状态已变化，请核对最新结果。')
    } catch { setNotice('未收到重试确认，正在重新核对。') }
    finally { sending.current = false; setBusy(false) }
  }
  const labels = { waiting: '等待新轮次', queued: '已排队', analyzing: '分析中', writing: '正在写入',
    archived: '本轮已写入', deleted: '已删除，未重新写入', paused: '待处理', unavailable: '暂时无法读取' }
  const checkOnly = ['uncertain', 'write'].includes(status?.issue)
  const confirming = status?.retryId && confirmation === status.retryId
  return h('section', { className: 'aster-archive', 'aria-label': '归档状态' },
    h('header', null, h('strong', null, '会话归档'),
      h('span', { role: 'status', 'data-paused': status?.phase === 'paused' }, labels[status?.phase] ?? '读取中…')),
    status?.endSeq >= 0 && status.phase !== 'archived' && h('small', null, (Number.isSafeInteger(status.turn) ? '第 ' + status.turn + ' 轮 · ' : '') + '日志位置 ' + status.endSeq
      + (status.waiting ? ' · 后续等待 ' + status.waiting + ' 轮' : '')),
    status?.phase === 'paused' && h('small', null, archiveIssues[status.issue]),
    status?.compact && h('small', null, '仅精简分析副本，原文不变。'),
    notice && h('small', { role: 'alert' }, notice),
    confirming && h('small', null, '将用该轮记录的模型重新分析，可能产生费用。恢复后按顺序处理等待轮次。'),
    status?.retryId && h('footer', null,
      confirming && h('button', { type: 'button', disabled: busy, onClick: () => setConfirmation('') }, '取消'),
      h('button', { type: 'button', className: 'aster-bind', disabled: busy,
        onClick: () => checkOnly || confirming ? retry() : setConfirmation(status.retryId) },
      busy ? '提交中…' : checkOnly ? '立即核对' : confirming ? '确认重试' : status.issue === 'oversize' ? '精简并重试' : '重新分析')),
    !confirming && h(ArchiveEventControl, { sessionId, libraryId }))
}

function DesktopWorkspaceBinding({ sessionId, useInput, inputActions, host }) {
  const { anchor, marker } = usePickerPosition()
  const { library, setLibrary, failure, retry } = useWorkspaceBinding(sessionId)
  const [open, setOpen] = React.useState(false)
  const [rows, setRows] = React.useState([] as SelectableLibrary[])
  React.useEffect(() => {
    function deleted(event) {
      setRows(items => items.filter(item => item.id !== event.detail))
      if (library?.id === event.detail) { setOpen(false); retry() }
    }
    document.addEventListener('asterism-library-deleted', deleted)
    return () => document.removeEventListener('asterism-library-deleted', deleted)
  }, [library, sessionId])
  useLibraryRename(({ id, name }) => {
    setLibrary(item => item?.id === id ? { ...item, name } : item)
    setRows(items => items.map(item => item.id === id ? { ...item, name } : item))
  })
  const [locked, setLocked] = React.useState(false)
  const [selected, setSelected] = React.useState('')
  const [name, setName] = React.useState('')
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const pending = React.useRef(false)
  const trigger = React.useRef(null)
  function close() { setOpen(false); trigger.current?.focus({ preventScroll: true }) }
  React.useEffect(() => {
    if (!open) return
    function outside(e: PointerEvent) { if (!anchor.current?.contains(e.target)) setOpen(false) }
    function escape(e: KeyboardEvent) { if (e.key === 'Escape') { e.stopPropagation(); close() } }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  async function refresh() {
    const result = await fetch(bindingUrl(sessionId) + '&options=1', { credentials: 'same-origin', cache: 'no-store' })
    const body = await result.json()
    if (!result.ok || body.session_id !== sessionId || !body.library?.id || !Array.isArray(body.libraries)
      || typeof body.locked !== 'boolean') throw new Error('Catalog unavailable')
    setLibrary(body.library)
    setLocked(body.locked)
    setRows(body.libraries)
    setSelected(body.library.id)
    setName('')
  }
  async function show() {
    setOpen(true)
    if (pending.current || failure) return
    pending.current = true
    setBusy('正在读取…'); setError(''); setNotice(''); setRows([]); setLocked(false)
    try { await refresh() }
    catch { setError('暂时无法读取可绑定的记忆库。') }
    finally { setBusy(''); pending.current = false }
  }
  const unchanged = selected === library?.id
  const incomplete = selected === 'create' && !name.trim()
  async function save() {
    if (pending.current || locked || unchanged || incomplete || !library) return
    pending.current = true
    setBusy('正在绑定…'); setError(''); setNotice('')
    const choice = selected === 'create' ? { new_library_name: name.trim() }
      : selected === 'default' ? { workspace_default: true } : { library_id: selected }
    try {
      const { response, body } = await workspaceRequest(sessionId, undefined, { ...choice, expected_library_id: library.id })
      if (body.state === 'binding-conflict') {
        await refresh()
        setError('绑定条件已变化，已重新读取当前库。')
        return
      }
      if (!response.ok) { setError(bindingMessage(response.status, body.state)); return }
      setLibrary(body.library)
      setSelected(body.library.id)
      setRows(current => current.some(item => item.id === body.library.id) ? current : [...current, body.library])
      setNotice('已绑定「' + body.library.name + '」')
    } catch {
      // A lost write response does not imply failure. Read once, never replay a create.
      try { await refresh(); setError('未收到确认，已重新读取当前绑定。') }
      catch { setRows([]); setError('未能确认绑定结果，请重新读取。') }
    } finally { pending.current = false; setBusy('') }
  }
  const label = failure || (library ? '选择记忆库 · ' + library.name : '加载记忆库')
  // After the first reply DSH transforms the composer. Its descendants can no
  // longer position against the viewport, so only the measuring marker stays there.
  const picker = h('div', { ref: anchor, className: 'aster-workspace' },
    h('style', null, pickerStyles),
    (library || failure) && h('button', { type: 'button', ref: trigger, className: 'aster-orbit-key',
      'aria-label': label, title: label, 'aria-expanded': open, 'aria-haspopup': 'dialog', onClick: open ? close : show },
      failure ? '!' : galaxyMark(24)),
    (open || library) && h('section', { className: 'aster-picker', hidden: !open, role: 'dialog', 'aria-label': '会话记忆库' },
      h('header', null, h('strong', null, '会话记忆库'),
        h('button', { type: 'button', 'aria-label': '关闭选库', onClick: close }, workspaceIcon('close', 15))),
      failure ? h('button', { type: 'button', onClick: () => { close(); retry() } }, '重试连接') :
      library && h(React.Fragment, null,
        h('small', null, '当前绑定 · ' + library.name),
        locked ? h('div', null, '本会话已有项目归档，绑定已锁定。请在新会话首次归档前选择其他库。') :
        rows.length > 0 && h(React.Fragment, null,
          h('select', { 'aria-label': '会话记忆库', value: selected, disabled: !!busy,
            onChange: e => { setSelected(e.target.value); setError(''); setNotice('') } },
            !rows.some(row => row.workspace_default) && h('option', { value: 'default' }, '使用工作区默认库'),
            rows.map(row => h('option', { key: row.id, value: row.id }, row.name + (row.workspace_default ? ' · 工作区默认' : ''))),
            h('option', { value: 'create' }, '新建独立库')),
          selected === 'create' && h('input', { 'aria-label': '新库名称', placeholder: '新库名称', autoFocus: true,
            maxLength: 255, value: name, disabled: !!busy, onChange: e => setName(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); void save() } } }),
          h('footer', null, h('small', { role: 'status' }, notice || (unchanged ? '当前已绑定' : incomplete ? '请填写库名' : '仅此会话生效')),
            h('button', { type: 'button', className: 'aster-bind', disabled: !!busy || unchanged || incomplete, onClick: save },
              busy || '确认绑定'))),
        busy && !rows.length && h('small', { role: 'status' }, busy),
        error && !rows.length && h('button', { type: 'button', onClick: show }, '重新读取'),
        open && h(ArchiveProgress, { key: library.id, sessionId, libraryId: library.id }),
        useInput && inputActions && h('div', { className: 'aster-prompt' },
          h(PromptLibrarySend, { sessionId, useInput, inputActions, host, eventsOnly: true })),
        open && h('div', { className: 'aster-me-access' }, h(SessionMeAccessControl, { sessionId }))),
      (failure || error) && h('div', { role: 'alert' }, failure || error)))
  return h(React.Fragment, null, h('span', { hidden: true, ref: marker }),
    require('react-dom').createPortal(picker, document.querySelector('[data-shell-overlay]') ?? document.body))
}
