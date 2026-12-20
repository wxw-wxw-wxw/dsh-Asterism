import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { serveKnowledge } from '../src/knowledge.ts'

const source = stripTypeScriptTypes(readFileSync(new URL('../src/knowledge-client.ts', import.meta.url), 'utf8'))
const load = (scope = {}) => vm.runInNewContext(`${source}\n;({ suggestKnowledgeRelease, KnowledgeLibrary, KnowledgeSourcePanel, parseKnowledgeCitation, knowledgeCitationQuery })`, scope)

test('the source opener accepts an exact text location and preserves full citation IDs', () => {
  const { parseKnowledgeCitation, knowledgeCitationQuery } = load({ URLSearchParams })
  const query = input => Object.fromEntries(knowledgeCitationQuery(parseKnowledgeCitation(input)))
  assert.deepEqual(query('`guide.md` 第 120–126 行'), { action: 'source-location', filename: 'guide.md', start_line: '120', end_line: '126' })
  assert.deepEqual(query('指南.txt@v2:L8-L9'), { action: 'source-location', filename: '指南.txt', version: '2', start_line: '8', end_line: '9' })
  assert.deepEqual(query('guide.md:10'), { action: 'source-location', filename: 'guide.md', start_line: '10', end_line: '10' })
  assert.deepEqual(query('guide.md#L10-L11'), { action: 'source-location', filename: 'guide.md', start_line: '10', end_line: '11' })
  assert.deepEqual(query('code `notes`.md:10'), { action: 'source-location', filename: 'code `notes`.md', start_line: '10', end_line: '10' })
  assert.deepEqual(query('`E5798A20-64C3-4C03-B1DA-68F5D9B1084F/v1/c8`'), {
    action: 'source', id: 'e5798a20-64c3-4c03-b1da-68f5d9b1084f', version: '1', chunk: '8',
  })
  for (const bad of ['guide.md', 'guide.md:5–4', 'guide.md:0', 'folder/guide.md:10', 'report.pdf:12', 'e5798a20-…/v1/c8',
    'guide.md@v0:3', 'guide.md:9007199254740993', 'guide.md:1\nmore']) assert.equal(parseKnowledgeCitation(bad), undefined, bad)
})

test('the bridge forwards only a bounded source location and preserves ambiguity status', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    return Response.json({ detail: 'internal text' }, { status: 409 })
  })
  const params = { action: 'source-location', filename: '指南.md', start_line: '3', end_line: '5', version: '2' }
  const bridge = extra => serveKnowledge(new Request(`http://localhost/?${new URLSearchParams({ ...params, ...extra })}`), new URL('http://127.0.0.1:8000'))
  const ambiguous = await bridge({})
  assert.equal(ambiguous.status, 409)
  assert.deepEqual(await ambiguous.json(), { state: 'request-unavailable' })
  assert.equal(calls[0].pathname, '/knowledge/sources/by-location')
  assert.deepEqual(Object.fromEntries(calls[0].searchParams), { filename: '指南.md', start_line: '3', end_line: '5', version: '2' })
  for (const invalid of [{ filename: '../指南.md' }, { start_line: '0' }, { end_line: '9007199254740993' }, { session_id: 'other' }]) {
    assert.equal((await bridge(invalid)).status, 400)
  }
  assert.equal(calls.length, 1)
})

test('file names prefill a single clear source release and leave ambiguous names blank', () => {
  const { suggestKnowledgeRelease } = load()
  for (const [name, product, release] of [
    ['postgresql-17-merge.md', 'postgresql', '17'], ['PG17 个人笔记.txt', 'postgresql', '17'],
    ['Go 1.25 学习笔记.md', 'go', '1.25'], ['Gin-v1.11.0-guide.pdf', 'gin', '1.11.0'],
    ['ＰＧ－１７－手册.md', 'postgresql', '17'],
  ]) {
    const suggestion = suggestKnowledgeRelease(name)
    assert.deepEqual([suggestion?.product, suggestion?.release], [product, release], name)
  }
  for (const name of ['我的数据库总结.md', 'Go 并发笔记.md', 'Go-17-tips.md', 'PostgreSQL 17 条建议.md', 'pg 2026-11-16.md',
    'postgresql-17-16.md', 'PostgreSQL 17 和 16 对比.md', 'postgresql-17-vs-16.md',
    'postgresql-17-archive-go1.25.md', 'gin-v1.11.0-rc.1.pdf', 'go1.25beta1.md']) {
    assert.equal(suggestKnowledgeRelease(name), undefined, name)
  }
})

function renderLibrary({ stored, read = () => undefined, respond = () => ({ ok: true }), enableAnswers = false }) {
  const state = new Map(), requests = []
  let cursor
  const React = { Fragment: Symbol('Fragment'), useLayoutEffect() {}, useState(initial) {
    const index = cursor++
    if (!state.has(index)) state.set(index, initial)
    return [state.get(index), value => state.set(index, value)]
  }, useRef(initial) {
    const index = cursor++
    if (!state.has(index)) state.set(index, { current: initial })
    return state.get(index)
  } }
  const h = (type, props, ...children) => ({ type, props, children })
  const { KnowledgeLibrary, KnowledgeSourcePanel } = load({ React, h, URLSearchParams, AbortSignal, AbortController, detailStyles: {}, timelineStyles: {},
    detailButton: (label, props) => h('button', props, label),
    usePanelRead: path => ({ result: path.includes('?offset=') ? { value: { documents: stored ? [stored] : [], next_offset: null } } : read(path),
      retry() {} }),
    async fetch(path, options) {
      requests.push({ url: new URL(path, 'http://localhost'), options })
      return respond(requests.length)
    },
  })
  function find(tree, matches) {
    if (!tree || typeof tree !== 'object') return undefined
    if (matches(tree)) return tree
    return tree.children?.flat(Infinity).map(child => find(child, matches)).find(Boolean)
  }
  const control = (type, matches = () => true) => {
    cursor = 0
    return find(KnowledgeLibrary({ enableAnswers }), node => node.type === type && matches(node))
  }
  const button = text => control('button', node => node.children.includes(text))
  return { control, button, requests, sourcePanel: () => control(KnowledgeSourcePanel) }
}

test('desktop Q&A carries only questions and queries, separates background, and clears follow-up context', async () => {
  const { control, button, requests } = renderLibrary({ enableAnswers: true, respond: () => Response.json({
    grounded: '', citations: [], evidence_count: 0, background: 'private model answer', suggestion: 'keyword', query: 'orbit',
  }) })
  const ask = async value => {
    control('input', n => n.props.type === 'search').props.onChange({ target: { value } })
    control('form', n => n.props.className === 'ak-compose').props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
  }
  await ask('first')
  assert.ok(control('strong', n => n.children.includes('以下为模型知识，未经当前文档验证')))
  assert.equal(requests[0].url.pathname, '/api/memoryhub/knowledge-answer')
  await ask('second')
  assert.deepEqual(JSON.parse(requests[1].options.body).previous, ['first · orbit'])
  button('清空问答').props.onClick()
  await ask('third')
  assert.deepEqual(JSON.parse(requests[2].options.body).previous, [])
  button('仅检索').props.onClick()
  assert.ok(button('关键词'))
  assert.equal(requests.length, 3)
})

test('stopping a question keeps its draft and discards a late answer', async () => {
  let finish
  const { control, button, requests } = renderLibrary({ enableAnswers: true,
    respond: () => new Promise(resolve => { finish = resolve }) })
  const field = () => control('input', n => n.props.type === 'search')
  field().props.onChange({ target: { value: 'original' } })
  control('form', n => n.props.className === 'ak-compose').props.onSubmit({ preventDefault() {} })
  button('停止生成').props.onClick()
  assert.equal(requests[0].options.signal.aborted, true)
  finish(Response.json({ grounded: '', background: 'late reply', citations: [] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(field().props.value, 'original')
  assert.equal(button('清空问答'), undefined)
})

test('the source form opens its location and tells the user how to resolve ambiguity', () => {
  let requested
  const { control, sourcePanel } = renderLibrary({ read(path) {
    if (!path.includes('action=source-location')) return undefined
    requested = new URL(path, 'http://localhost')
    return { error: 'conflict', status: 409 }
  } })
  control('input', node => node.props.placeholder === 'guide.md:120–126').props.onChange({ target: { value: 'guide.md:7–9' } })
  control('form', node => node.children[0]?.children?.includes('出处编号或文件位置')).props.onSubmit({ preventDefault() {} })
  const panel = sourcePanel()
  const rendered = panel.type(panel.props)
  assert.equal(rendered.props['aria-label'], '文档出处')
  assert.deepEqual(Object.fromEntries(requested.searchParams), { action: 'source-location', filename: 'guide.md', start_line: '7', end_line: '9' })
  assert.match(rendered.children.find(node => node?.props?.role === 'alert').children[0], /请补充修订号或使用完整出处编号/)
})

test('the upload form sends reviewed labels, leaves notes unversioned, and infers from the replacement file', async () => {
  const stored = { id: 'doc-16', name: '旧手册', filename: 'postgresql-16-merge.md', current_version: 3,
    chunk_count: 1, source_product: 'postgresql', source_release: '16' }
  const { control, button, requests } = renderLibrary({ stored })
  const product = () => control('input', node => node.props.placeholder === 'postgresql')
  const release = () => control('input', node => node.props.placeholder === '17')
  const file = name => control('input', node => node.props.type === 'file').props.onChange({
    target: { files: [new File(['fixture body'], name)] },
  })
  async function submit() {
    control('form').props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
    return Object.fromEntries(requests.at(-1).url.searchParams)
  }

  const details = { open: false }
  control('details').props.ref.current = details
  file('go-1.25-notes.md')
  assert.ok(details.open)
  assert.deepEqual([product().props.value, release().props.value], ['go', '1.25'])
  release().props.onChange({ target: { value: '1.25.2' } })
  assert.deepEqual(await submit(), { filename: 'go-1.25-notes.md', source_product: 'go', source_release: '1.25.2' })

  file('postgresql-17-merge.md')
  file('我的数据库总结.md')
  assert.deepEqual([product().props.value, release().props.value], ['', ''])
  assert.deepEqual(await submit(), { filename: '我的数据库总结.md' })

  button('替换文档').props.onClick()
  file('postgresql-17-merge.md')
  assert.deepEqual(await submit(), { id: stored.id, version: '3', filename: 'postgresql-17-merge.md',
    source_product: 'postgresql', source_release: '17' })

  button('替换文档').props.onClick()
  file('更新后的通用笔记.md')
  assert.deepEqual([product().props.value, release().props.value], ['', ''])
  button('沿用原标签').props.onClick()
  assert.equal(release().props.value, '16')
  button('清空资料版本').props.onClick()
  assert.deepEqual(await submit(), { id: stored.id, version: '3', filename: '更新后的通用笔记.md', clear_source_label: 'true' })

  button('替换文档').props.onClick()
  file(stored.filename)
  product().props.onChange({ target: { value: '' } })
  release().props.onChange({ target: { value: '' } })
  assert.deepEqual(await submit(), { id: stored.id, version: '3', filename: stored.filename, clear_source_label: 'true' })
  assert.equal(requests.length, 5)
  assert.ok(requests.every(({ url, options }) => url.pathname === '/api/memoryhub/knowledge-upload' && options.method === 'POST'))
})

test('ranked document navigation opens only the chosen revision and steps between chunks', () => {
  let query
  const { control, button, sourcePanel } = renderLibrary({ read(path) {
    if (!path) return undefined
    query = Object.fromEntries(new URL(path, 'http://localhost').searchParams)
    if (query.action === 'source') return { value: { document_id: 'selected', version: 3, chunk: 7 } }
    if (query.action === 'ranked-documents') return { value: { documents: [
      { document_id: 'selected', filename: 'guide.md', version: 3, chunks: 8, best: [7, 2] },
    ] } }
  } })
  control('input', node => node.props.type === 'search').props.onChange({ target: { value: 'test' } })
  control('form', node => node.children.some(child => child?.children?.includes('检索文档'))).props.onSubmit({ preventDefault() {} })
  button('查看片段 7').props.onClick()
  const panel = sourcePanel()
  const content = panel.type(panel.props)
  assert.deepEqual(query, { action: 'source', id: 'selected', version: '3', chunk: '7' })
  const pager = content.children.at(-1).children.find(child => child?.type === 'nav')
  pager.children.at(-1).props.onClick()
  assert.equal(sourcePanel().props.source.chunk, 8)
  assert.equal(sourcePanel().props.source.version, 3)
})

test('direct passage toggles return to two-layer search even if the vector index goes offline', () => {
  let status = 'ready', action
  const { control, button } = renderLibrary({ read(path) {
    if (!path) return
    const params = new URL(path, 'http://localhost').searchParams
    if (params.get('action') === 'vector-status') return { value: { status } }
    action = params.get('action')
    assert.equal(params.get('q'), 'sync.WaitGroup')
    return { value: action === 'ranked-documents' ? { documents: [] } : { matches: [] } }
  } })
  assert.equal(button('文档优先'), undefined)
  control('input', node => node.props.type === 'search').props.onChange({ target: { value: 'sync.WaitGroup' } })
  control('form', node => node.props.className === 'ak-compose').props.onSubmit({ preventDefault() {} })
  function check(expected) {
    assert.equal(button('关键词').props['aria-pressed'], expected === 'search')
    assert.equal(button('向量').props['aria-pressed'], expected === 'vector-search')
    assert.equal(action, expected)
  }
  check('ranked-documents')
  button('关键词').props.onClick()
  check('search')
  button('关键词').props.onClick()
  check('ranked-documents')
  button('向量').props.onClick()
  check('vector-search')
  status = 'disabled'
  assert.equal(button('向量').props.disabled, false)
  button('向量').props.onClick()
  assert.equal(button('向量'), undefined)
  assert.equal(action, 'ranked-documents')
})

test('a submitted release filter changes all search modes and distinguishes a missing release', () => {
  let query
  const { control, button } = renderLibrary({ read(path) {
    if (!path) return undefined
    const params = new URL(path, 'http://localhost').searchParams
    if (params.get('action') === 'vector-status') return { value: { status: 'ready' } }
    query = Object.fromEntries(params)
    return { value: { matches: [], ...(query.source_release && { source_scope: { source_product: query.source_product,
      source_release: query.source_release, status: query.source_release === '18' ? 'missing' : 'present' } }) } }
  } })
  const getField = text => control('label', node => node.children.includes(text)).children.find(child => child?.type === 'input')
  const type = (label, value) => getField(label).props.onChange({ target: { value } })
  function submit() {
    control('form', node => node.children.some(child => child?.children?.includes('检索文档'))).props.onSubmit({ preventDefault() {} })
  }
  const paragraph = text => control('p', node => node.children.includes(text))
  type('检索文档', 'MERGE WHEN')
  type('限定产品', 'postgresql')
  submit()
  assert.ok(paragraph('请同时填写英文产品标识和数字版本，例如 postgresql 和 17。'))
  assert.equal(query, undefined)

  type('限定版本', '17')
  submit()
  assert.ok(paragraph('没有匹配的文档片段。'))
  assert.deepEqual(query, { action: 'ranked-documents', q: 'MERGE WHEN', source_product: 'postgresql', source_release: '17' })
  button('关键词').props.onClick()
  assert.ok(paragraph('资料范围 postgresql 17'))
  assert.deepEqual(query, { action: 'search', q: 'MERGE WHEN', source_product: 'postgresql', source_release: '17' })
  button('向量').props.onClick()
  assert.ok(paragraph('资料范围 postgresql 17'))
  assert.deepEqual(query, { action: 'vector-search', q: 'MERGE WHEN', source_product: 'postgresql', source_release: '17' })
  button('向量').props.onClick()
  assert.ok(paragraph('资料范围 postgresql 17'))
  assert.deepEqual(query, { action: 'ranked-documents', q: 'MERGE WHEN', source_product: 'postgresql', source_release: '17' })
  button('向量').props.onClick()

  assert.equal(getField('检索文档').props.value, '')
  type('检索文档', 'MERGE WHEN')
  type('限定版本', '18')
  submit()
  assert.ok(paragraph('文档库中没有标记为此版本的当前资料。'))
  button('清除搜索').props.onClick()
  assert.deepEqual([getField('限定产品').props.value, getField('限定版本').props.value], ['', ''])
  type('检索文档', 'MERGE WHEN')
  submit()
  assert.ok(paragraph('没有匹配的文档片段。'))
  assert.deepEqual(query, { action: 'ranked-documents', q: 'MERGE WHEN' })
})

test('conversation retains earlier hits without changing the next query or keeping deleted content', async () => {
  const stored = { id: 'guide', name: 'guide.md', current_version: 1, chunk_count: 2 }
  let query
  const { control, button } = renderLibrary({ stored, read(path) {
    if (!path.includes('action=ranked-documents')) return
    query = new URL(path, 'http://localhost').searchParams.get('q')
    return { value: { documents: [{ document_id: 'guide', filename: 'guide.md', version: 1, chunks: 2,
      best: [query === 'first' ? 1 : 2] }] } }
  } })
  for (const term of ['first', 'next']) {
    control('input', node => node.props.type === 'search').props.onChange({ target: { value: term } })
    control('form', node => node.props.className === 'ak-compose').props.onSubmit({ preventDefault() {} })
    assert.ok(control('article'))
    assert.equal(query, term)
  }
  assert.ok(button('查看片段 1'))
  assert.ok(button('查看片段 2'))
  button('文档管理').props.onClick()
  button('删除文档').props.onClick()
  button('确认删除文档').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(button('查看片段 1'), undefined)
  button('清除搜索').props.onClick()
  assert.equal(button('查看片段 2'), undefined)
})

test('Knowledge owns file dragenter through drop without activating DSH attachments or auto-upload', async () => {
  const { control, button, requests } = renderLibrary({})
  const drop = (...files) => {
    const panel = control('div', node => node.props.className === 'asterism-knowledge')
    const dataTransfer = { types: ['Files'], files }
    for (const handler of ['onDragEnter', 'onDragOver', 'onDrop']) {
      let prevented = false, stopped = false
      panel.props[handler]({ type: handler.slice(2).toLowerCase(), dataTransfer,
        stopPropagation() { stopped = true }, preventDefault() { prevented = true },
      })
      assert.ok(prevented && stopped, handler)
    }
  }
  const file = new File(['test'], 'postgresql-17-notes.md')
  drop(file)
  button('＋ 导入文档').props.onClick()
  assert.equal(button('导入').props.disabled, true)
  drop(new File(['text'], 'bad.exe'))
  assert.equal(button('导入').props.disabled, true)
  drop({ name: 'large.txt', size: 16 * 1024 * 1024 + 1 })
  assert.equal(button('导入').props.disabled, true)
  const other = new File(['hello'], 'notebook.txt')
  drop(file, new File(['text'], 'bad.exe'), other)
  assert.equal(button('导入').props.disabled, false)
  assert.equal(requests.length, 0)
  const form = control('form')
  form.props.onSubmit({ preventDefault() {} })
  form.props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 2)
  assert.equal(requests[0].options.body, file)
  assert.equal(requests[0].url.searchParams.get('source_release'), '17')
  assert.equal(requests[1].options.body, other)
  assert.equal(requests[1].url.searchParams.has('source_release'), false)
})

test('multi-select preserves per-file labels and retries only failed uploads', async () => {
  const { control, button, requests } = renderLibrary({ respond: n => n === 2
    ? { ok: false, status: 409, json: async () => ({}) } : { ok: true } })
  button('＋ 导入文档').props.onClick()
  const picker = control('input', node => node.props.type === 'file')
  assert.ok(picker.props.multiple)
  const files = ['go1.25.md', 'postgresql-17.pdf', 'notes.txt'].map(name => new File(['test'], name))
  picker.props.onChange({ target: { files } })
  control('button', node => node.props.key === 1).props.onClick()
  const release = () => control('input', node => node.props.placeholder === '17')
  assert.equal(release().props.value, '17')
  release().props.onChange({ target: { value: '17.2' } })
  const submit = async () => {
    control('form').props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
  }
  await submit()
  assert.deepEqual(requests.map(r => r.url.searchParams.get('source_release')), ['1.25', '17.2', null])
  assert.equal(release().props.value, '17.2')
  assert.equal(button('导入').props.disabled, false)
  await submit()
  assert.deepEqual(requests.map(r => r.options.body.name), [...files, files[1]].map(f => f.name))
})

test('replacing a revision cannot accept multiple documents', () => {
  const { control, button, requests } = renderLibrary({ stored: { id: 'one', name: 'guide', current_version: 2 } })
  button('替换文档').props.onClick()
  assert.equal(control('input', node => node.props.type === 'file').props.multiple, false)
  control('div', node => node.props.className === 'asterism-knowledge').props.onDrop({
    type: 'drop', dataTransfer: { types: ['Files'], files: ['a.md', 'b.md'].map(name => new File(['test'], name)) },
    stopPropagation() {}, preventDefault() {},
  })
  assert.equal(button('保存新版本').props.disabled, true)
  assert.equal(requests.length, 0)
})
