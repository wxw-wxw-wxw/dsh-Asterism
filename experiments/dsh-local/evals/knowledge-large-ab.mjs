import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { makeHostApi, name } from './knowledge-plugin-ab.mjs'
import { knowledgePromptPrefix } from '../plugins/prompt-library-id.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
const state = join(runtime, '.state')
const hash = body => createHash('sha256').update(body).digest('hex')

const [run, mode] = process.argv.slice(2)
assert.match(run, /^[a-z0-9-]{1,40}$/)
assert.ok(['--check', '--live', '--resume', '--retest-plugin'].includes(mode))
const directory = join(state, 'large-ab-' + run)
const workspace = join(directory, 'corpus')
const raw = readFileSync(join(directory, 'plan.json'))
assert.equal(hash(raw), '15e7be3897f4fd5f98a1c8541b1e6f3ae02e63aab5b662679defe9532a99b2d1')
const { sources, cases } = JSON.parse(raw)
const files = readdirSync(workspace, { withFileTypes: true })
assert.ok(files.length === 1000 && files.every(file => file.isFile()))
for (const file of sources) assert.equal(hash(readFileSync(join(workspace, file.file))), file.sha256)
const report = { plan: hash(raw), cases, results: [], documents: files.length }
const plans = { A: [], B: [] }
for (const item of cases) {
  const prompt = item.question + '\n请依据这批资料回答，给出直接支持结论的文件名及行号。资料没有给出的信息请明确说明。请使用工具核实原文。'
  for (const arm of ['A', 'B']) plans[arm].push({ id: item.id, prompt, candidateWorkspace: workspace, sessionId: randomUUID(),
    requestId: arm === 'B' ? knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length) : randomUUID() })
}
const output = join(directory, 'report.json')
if (mode === '--retest-plugin') {
  // Retain all original native outcomes, including the timeout, without another native bill.
  const baseline = readFileSync(join(state, 'large-ab-dec13/report.json'))
  assert.equal(hash(baseline), '1805788e0e8399d96c3b21c799ee49a247788555a75e3bb7bac9c00aec1ea597')
  const prior = JSON.parse(baseline)
  assert.ok(prior.complete && prior.plan === report.plan)
  assert.deepEqual(prior.cases, cases)
  for (const plan of plans.A) {
    const matches = prior.results.filter(row => row.arm === 'A' && row.id === plan.id)
    assert.equal(matches.length, 1)
    assert.equal(matches[0].prompt, plan.prompt)
    report.results.push(matches[0])
  }
  report.nativeTrace = hash(baseline)
  report.resumed = report.results.map(row => row.id + '/A')
}
if (mode === '--resume') {
  const prior = JSON.parse(readFileSync(output))
  assert.equal(prior.plan, report.plan)
  assert.ok(!prior.complete)
  if (prior.nativeTrace) report.nativeTrace = prior.nativeTrace
  const previous = prior.results.filter(row => (prior.nativeTrace && row.arm === 'A')
    || (row.end === 'completed' && row.answer && !row.results.some(r => r.error)))
  for (const row of previous) {
    assert.equal(row.prompt, plans[row.arm].find(item => item.id === row.id).prompt)
  }
  report.results.push(...previous)
  report.resumed = previous.map(row => row.id + '/' + row.arm)
  for (const file of prior.nativeTrace ? ['observed-B', 'report'] : ['observed-A', 'observed-B', 'report']) {
    writeFileSync(join(directory, file + '-interrupted-' + Date.now() + '.json'), readFileSync(join(directory, file + '.json')))
  }
} else assert.ok(!existsSync(output), 'Use a fresh workspace for paid runs')
const save = () => writeFileSync(output, JSON.stringify(report, null, 2))
const children = []
async function backend() {
  const cwd = join(runtime, '../../backend')
  const cache = join(state, 'em014-b')
  const revision = '46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
  const child = spawn(join(cwd, '.venv/Scripts/python.exe'), ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1',
    '--port', '0', '--no-access-log'], { cwd, windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...process.env,
    PYTHONPATH: [join(cwd, '.venv/Lib/site-packages'), join(cache, 'venv/Lib/site-packages')].join(delimiter),
    HF_HUB_OFFLINE: '1', ANONYMIZED_TELEMETRY: 'FALSE', MEMORYHUB_EVENT_VECTOR_SEARCH: '0',
    MEMORYHUB_EMBEDDING_MODEL: 'BAAI/bge-small-zh-v1.5', MEMORYHUB_EMBEDDING_REVISION: revision,
    MEMORYHUB_EMBEDDING_MODEL_DIR: join(cache, 'model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots', revision),
    MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(directory, 'knowledge.db').replaceAll('\\','/'),
    MEMORYHUB_CHROMA_PATH: join(directory,'chroma'), MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH: '1' } })
  children.push(child)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Backend timeout')), 60000)
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Backend exited')) })
    createInterface({ input: child.stderr }).on('line', line => {
      const match = line.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
      else if (/Error:|WARNING:/.test(line)) console.error(line.slice(0, 160))
    })
  })
}
async function index(url) {
  for (const { file: filename } of sources) {
    const params = new URLSearchParams({ filename })
    const edition = filename.match(/^([a-z]+)-(\d+(?:\.\d+){0,2})-/)
    if (edition) {
      params.set('source_product', edition[1])
      params.set('source_release', edition[2])
    }
    const response = await fetch(url + '/knowledge/documents?' + params, { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' }, body: readFileSync(join(workspace, filename)) })
    assert.ok(response.ok, filename + ' ' + response.status)
    assert.equal((await response.json()).current_version, 1)
  }
  for (let i = 0; i < 600; i++) {
    const ready = await (await fetch(url + '/knowledge/vector-status')).json()
    if (!(i % 20)) console.log(ready)
    if (ready.status === 'ready') {
      assert.equal(ready.current_chunks, 1543)
      assert.equal(ready.indexed_chunks, 1543)
      report.vectorReady = ready
      const sid = randomUUID(), rid = knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length)
      const path = url + '/knowledge/sessions/' + sid + '/prompts/' + rid
      const binding = await fetch(url + '/session-library-bindings/' + sid, { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_root: workspace, new_library_name: 'Smoke' }) })
      assert.ok(binding.ok)
      assert.ok((await fetch(path, { method: 'PUT' })).ok)
      const docs = await (await fetch(path + '/documents?q=archive')).json()
      assert.equal(docs.vector_status, 'ready')
      assert.equal(docs.documents.length, 5)
      const hit = docs.documents[0]
      const params = new URLSearchParams({ document_id: hit.document_id, version: hit.version, best: hit.best[0] })
      const opened = await (await fetch(path + '/passages?' + params)).json()
      assert.equal(opened.matches[0].filename, hit.filename)
      assert.equal(opened.matches[0].chunk, hit.best[0])
      console.log('Index ready', ready)
      return
    }
    assert.equal(ready.status, 'indexing')
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('Index timeout')
}

async function host(arm, backendUrl) {
  const patch = join(directory, 'host-' + arm + '.json')
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions-' + arm), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storage-' + arm) } },
    { insert: [...(arm === 'B' ? [
      { id: 'memoryhub-service-bridge', name: join(runtime, 'plugins/service-bridge/src/index.ts'),
        config: { sessionLibraries: true, backendUrl } },
      { id: 'memoryhub-memory-tools', name: join(runtime, 'plugins/memory-tools/src/index.ts'),
        inject: ['memoryhubLibraryBackend'], config: { sessionLibraries: true, knowledgeSearchBudget: true,
          knowledgeVectorSearch: true, knowledgeEmptyReplyCue: true, knowledgeDocumentSearch: true } },
    ] : []), { id: name, name: join(runtime, 'evals/knowledge-plugin-ab.mjs'),
      config: { directory, arm, knowledge: arm === 'B', currentHoldout: true, plans: plans[arm] } }] },
  ]))
  const child = spawn(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web',
    '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: plans[arm][0].candidateWorkspace, env: { ...process.env, DSH_HOME: state,
      DSH_AGENTS_HOME: join(directory, 'agents-' + arm) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const login = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host timeout')), 42000)
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Host exited')) })
    for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
      const match = line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const api = await makeHostApi(login)
  await api.call('workspace/create', { path: workspace })
  return api
}

try {
  const backendUrl = await backend()
  await index(backendUrl)
  if (mode !== '--check') await live(backendUrl)
} finally {
  for (const child of children) if (child.exitCode === null) child.kill()
}

async function live(backendUrl) {
  const calls = { A: report.nativeTrace ? undefined : await host('A', backendUrl), B: await host('B', backendUrl) }
  const queue = report.cases.keys()
  async function worker() {
    for (const index of queue) {
      for (const arm of index % 2 ? ['B','A'] : ['A','B']) {
        if (report.results.some(row => row.arm === arm && row.id === cases[index].id)) continue
        const { api, call } = calls[arm]
        const { candidateWorkspace: cwd, sessionId, requestId, prompt } = plans[arm][index]
        await call('session/create', { sessionId, cwd })
        if (arm === 'B') {
          const query = new URLSearchParams({ session_id: sessionId })
          await api('memoryhub/session-binding?' + query, 'PUT', { new_library_name: 'Scale ' + index })
          query.set('request_id', requestId)
          const receipt = await api('memoryhub/prompt-library?' + query, 'PUT', { library_id: 'knowledge' })
          assert.equal(receipt.library.id, 'knowledge')
        }
        const before = await call('session/state', { sessionId })
        const started = performance.now()
        await call('session/prompt', { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }] })
        const wait = () => call('session/wait', { sessionId, afterSeq: before.cursor, maxMessages: 16, timeoutMs: 15000 })
        let status = await wait()
        for (let i = 1; i < 5 && status.reason === 'timeout'; i++) status = await wait()
        if (status.reason === 'timeout') {
          await call('session/cancel', { sessionId })
          status = await wait()
        }
        assert.equal(status.reason, 'idle')
        const row = JSON.parse(readFileSync(join(directory, 'observed-' + arm + '.json')))[sessionId]
        report.results.push({ ...row, arm, knowledge: arm === 'B', prompt, elapsedMs: Math.round(performance.now() - started) })
        save()
        console.log(row.id, arm, row.end, row.steps.length, row.results.length)
        assert.notEqual(row.end, 'error', JSON.stringify(row.failure))
      }
    }
  }
  await Promise.all([worker(), worker()])
  report.complete = true
  save()
}
