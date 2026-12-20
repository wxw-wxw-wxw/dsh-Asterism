type LibraryChoice = { library_id: string } | { new_library_name: string } | { workspace_default: true }
type PendingLibrarySession = { id: string, workspaceId: string, choice: LibraryChoice, created: boolean }

function useSessionLibrariesEnabled() {
  const [enabled, setEnabled] = React.useState(false)
  React.useEffect(() => {
    const controller = new AbortController()
    fetch(sessionLibrariesPath, { method: 'HEAD', credentials: 'same-origin', signal: controller.signal })
      .then(response => { if (!controller.signal.aborted) setEnabled(response.status === 204) }).catch(() => {})
    return () => controller.abort()
  }, [])
  return enabled
}

function SessionLibraryLabel({ sessionId, useInput, inputActions, host }: {
  sessionId: string, useInput: any, inputActions: any, host: Context
}) {
  const enabled = useSessionLibrariesEnabled()
  const { library, setLibrary, retry, failure } = useWorkspaceBinding(enabled ? sessionId : '')
  useLibraryRename(({ id, name }) => setLibrary(item => item?.id === id ? { ...item, name } : item))
  if (failure) return h('div', { role: 'status' }, failure, ' ', h('button', { type: 'button', onClick: retry }, '重试'))
  return library ? h('div', { style: { fontSize: 12, padding: '4px 8px' } },
    h('div', null, '项目库 · ', library.name),
    h('p', { style: { margin: '4px 0' } },
      '新对话自动归档。工程写入绑定库，闲聊写入 Chat。意图判断和归档分析会使用当前模型。'),
    h(SessionMeAccessControl, { key: 'me-' + sessionId, sessionId }),
    h(PromptLibrarySend, { key: sessionId, sessionId, useInput, inputActions, host })) : null
}

function SessionLibraryLauncher({ host }: { host: Context }) {
  const enabled = useSessionLibrariesEnabled()
  const [open, setOpen] = React.useState(false)
  const [libraries, setLibraries] = React.useState(null as SelectableLibrary[] | null)
  const [workspaceId, setWorkspace] = React.useState('')
  const [selected, setSelected] = React.useState('')
  const [name, setName] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef(null as PendingLibrarySession | null)
  const inFlight = React.useRef(false)

  if (!enabled) return null
  const sessions = host.get('sessions') as any, navigation = host.get('uiWorkspace') as any
  const workspaces = (host.get('workspaces') as any)?.list.getSnapshot().items ?? []

  async function load() {
    setOpen(true)
    setError('')
    try {
      const result = await fetch(sessionLibrariesPath, { credentials: 'same-origin', cache: 'no-store' })
      if (!result.ok) throw new Error('catalog')
      setLibraries((await result.json()).libraries)
    } catch { setError('暂时无法读取库。请检查本地记忆服务后重试。') }
  }

  async function submit(event) {
    event.preventDefault()
    if (inFlight.current) return
    const choice: LibraryChoice = selected === 'create' ? { new_library_name: name.trim() }
      : selected ? { library_id: selected } : { workspace_default: true }
    const attempt: PendingLibrarySession = pending.current ?? { id: crypto.randomUUID(), workspaceId, choice, created: false }
    pending.current = attempt
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      if (!attempt.created) {
        const actual = await sessions.create({ sessionId: attempt.id, ...(attempt.workspaceId ? { workspaceId: attempt.workspaceId } : {}) })
        if (actual !== attempt.id) throw new Error('session-identity')
        attempt.created = true
      }
      const response = await fetch(bindingUrl(attempt.id), { method: 'PUT', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(attempt.choice) })
      if (response.status === 409) { setError('这个库无法绑定到当前工作区，或该会话已绑定其他库。'); return }
      if (!response.ok || (await response.json()).session_id !== attempt.id) throw new Error('binding')
      navigation.openSession(attempt.id)
      close()
    } catch { setError('创建或绑定未确认。重试会继续使用这次会话。') }
    finally { setBusy(false); inFlight.current = false }
  }

  function close() {
    pending.current = null
    setOpen(false)
    setName('')
    setSelected('')
    setError('')
  }

  const locked = busy || Boolean(pending.current)
  const control = timelineStyles.control
  return h(React.Fragment, null,
    h('button', { type: 'button', style: { ...timelineStyles.toggle, bottom: 104 }, onClick: () => open ? close() : void load(),
      disabled: busy, 'aria-expanded': open }, '新建记忆会话'),
    open && h('aside', { style: { ...timelineStyles.panel, bottom: 148 }, 'aria-labelledby': 'memoryhub-library-session-heading' },
      h('h2', { id: 'memoryhub-library-session-heading' }, '新建记忆会话'),
      error && h('p', { role: 'alert' }, error),
      libraries === null ? h('button', { type: 'button', style: control, onClick: load }, '重新加载库')
        : h('form', { onSubmit: submit, style: { display: 'grid', gap: 12 } },
          h('label', { style: timelineStyles.label }, '工作区', h('select', { style: control, value: workspaceId, disabled: locked,
            onChange: event => setWorkspace(event.target.value) }, h('option', { value: '' }, 'DSH 默认工作区'),
          workspaces.map(row => h('option', { key: row.workspaceId, value: row.workspaceId }, row.title)))),
          h('label', { style: timelineStyles.label }, '项目库', h('select', { style: control, value: selected, disabled: locked,
            onChange: event => setSelected(event.target.value) }, h('option', { value: '' }, '使用工作区默认库'),
          h('option', { value: 'create' }, '新建独立库'),
          libraries.map(row => h('option', { key: row.id, value: row.id }, row.name)))),
          selected === 'create' && h('label', { style: timelineStyles.label }, '库名称', h('input', { style: control, required: true,
            maxLength: 255, value: name, disabled: locked, onChange: event => setName(event.target.value) })),
          h('button', { type: 'submit', style: control, disabled: busy || (selected === 'create' && !name.trim()) }, busy ? '正在绑定…' : pending.current ? '重试绑定' : '创建并打开')),
      h('button', { type: 'button', style: control, onClick: close, disabled: busy }, '关闭')))
}
