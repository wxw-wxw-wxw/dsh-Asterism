type PromptLibrary = { id: string, name: string, kind: 'project' | 'custom' | 'chat' }
type PendingLibraryPrompt = { id: string, library: string, text: string, directory: string, rev: number, dispatched: boolean }

function PromptLibrarySend({ sessionId, useInput, inputActions, host, eventsOnly = false }) {
  const input = useInput(state => state)
  const latest = React.useRef(input)
  latest.current = input
  const [catalog, setCatalog] = React.useState(null as PromptLibrary[] | null)
  useLibraryRename(({ id, name }) => setCatalog(rows =>
    rows?.map(item => item.id === id ? { ...item, name } : item) ?? null))
  const [selected, setSelected] = React.useState('')
  const [referenceMode, setReferenceMode] = React.useState(false)
  const [directory, setDirectory] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [note, setNote] = React.useState('')
  const pending = React.useRef(null as PendingLibraryPrompt | null)
  const locked = React.useRef(false)
  const plain = input?.phase === 'plain' && input.attachmentIds?.length === 0 && input.occurrences?.length === 0
  const sendable = plain && input.draft.trim() && !input.draft.trimStart().startsWith('/')
  const followsReference = selected === 'knowledge' && referenceMode
  const directoryQuery = followsReference ? directory.trim() : ''
  const ready = selected && sendable && (!followsReference || directoryQuery)

  async function load() {
    setNote('')
    try {
      const response = await fetch('/api/memoryhub/prompt-libraries', { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) throw new Error('catalog')
      setCatalog((await response.json()).libraries)
    } catch { setNote('暂时无法读取可选记忆库。') }
  }

  async function send() {
    if (locked.current || !pending.current && !ready) return
    const prefix = selected === 'knowledge' ? knowledgePromptPrefix : promptLibraryPrefix
    const attempt = pending.current ?? { id: prefix + crypto.randomUUID().slice(prefix.length),
      library: selected, text: input.draft, directory: directoryQuery, rev: input.draftRev, dispatched: false }
    pending.current = attempt
    locked.current = true
    setBusy(true)
    setNote('')
    try {
      const params = new URLSearchParams({ session_id: sessionId, request_id: attempt.id })
      const response = await fetch('/api/memoryhub/prompt-library?' + params, { method: 'PUT', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ library_id: attempt.library }) })
      if (!response.ok) {
        // An earlier dispatch may have succeeded even if its receipt was lost.
        if (attempt.dispatched) throw new Error('selection retry')
        pending.current = null
        setNote('未能授权本次搜索，消息未发送。请重新选择。')
        return
      }
      const receipt = await response.json()
      if (receipt.session_id !== sessionId || receipt.request_id !== attempt.id || receipt.library?.id !== attempt.library) {
        throw new Error('receipt')
      }
      const sessions = host.get('sessions') as any
      const binding = sessions.binding(sessionId)
      if (!binding) throw new Error('session')
      if (!attempt.dispatched && (latest.current?.phase !== 'plain' || latest.current.draftRev !== attempt.rev
        || latest.current.draft !== attempt.text)) {
        pending.current = null
        setNote('草稿已变化。请核对内容后重新发送。')
        return
      }
      attempt.dispatched = true
      const content = [{ type: 'text', text: attempt.text }]
      if (attempt.directory) content.push({ type: 'text', text: knowledgeReferenceLabel + attempt.directory })
      const result = await binding.session.prompt(content, 'queue', undefined, attempt.id)
      if (!result.ok) throw new Error('prompt')
      if (latest.current?.draftRev === attempt.rev && latest.current?.draft === attempt.text) inputActions.setDraft('')
      pending.current = null
      setSelected('')
      setReferenceMode(false)
      setDirectory('')
      if (attempt.directory) setNote('已按两阶段回查发送，本轮仅查文档。')
      else setNote(attempt.library === 'knowledge' ? '已发送，本轮仅查文档。' : '已发送。本次只搜索所选库。')
    } catch { setNote('发送尚未确认。重试会使用同一条消息与库。') }
    finally { locked.current = false; setBusy(false) }
  }

  return h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 } },
    catalog === null ? h('button', { type: 'button', onClick: load }, '选择本次搜索库') : h(React.Fragment, null,
      h('label', null, '本次搜索库 ', h('select', { value: selected, disabled: busy || Boolean(pending.current),
        onChange: event => { setSelected(event.target.value); setReferenceMode(false); setDirectory('') } },
      h('option', { value: '' }, eventsOnly ? '选择本次搜索库' : '使用会话默认库'),
      !eventsOnly && h('option', { value: 'knowledge' }, 'Knowledge · 文档库'),
      catalog.map(library => h('option', { key: library.id, value: library.id }, library.name)))),
      selected === 'knowledge' && h('span', null, '本轮只开放文档查询工具，会话历史仍可见。'),
      selected === 'knowledge' && h('label', null, h('input', { type: 'checkbox', checked: referenceMode,
        disabled: busy || Boolean(pending.current), onChange: event => setReferenceMode(event.target.checked) }), '两阶段回查'),
      followsReference && h('label', null, '目录关键词 ', h('input', { type: 'text', value: directory, maxLength: 200,
        placeholder: '目录中的条目名称', disabled: busy || Boolean(pending.current),
        onChange: event => setDirectory(event.target.value) })),
      h('button', { type: 'button', disabled: busy || !pending.current && !ready, onClick: send },
        pending.current && !busy ? '重试按所选库发送' : '按所选库发送'),
      eventsOnly && h('small', null, '仅本次搜索生效，回车仍按默认方式发送。'),
      selected && !sendable && !pending.current && h('span', null, !input?.draft?.trim() ? '请先在会话输入框填写问题。' : '支持普通文本。附件、引用和命令请用普通发送。')),
    note && h('span', { role: 'status' }, note))
}

