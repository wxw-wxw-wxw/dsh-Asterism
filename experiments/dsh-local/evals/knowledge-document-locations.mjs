import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { makeHostApi, name } from './knowledge-plugin-ab.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
const state = join(runtime, '.state')
const hash = body => createHash('sha256').update(body).digest('hex')
const digests = {
  'rag-formal-v1': 'dd65d80e4f30052bae835dff959d751d7892eafa0bff9aba50297fd086231350',
  'rag-synthetic-overall-dec11': 'f85703da00328199e3844c0f87f48c64230310f83637160f6ff8dba202f19733',
}
const [run, mode] = process.argv.slice(2)
assert.match(run, /^[a-z0-9-]{1,48}$/)
assert.ok(['--check', '--live'].includes(mode))
const raw = readFileSync(join(state, 'document-locations-dec13.json'))
assert.equal(hash(raw), '7524e90869a83a966ce7020c5ad398f548fa70bfaf676adef597470487442696')
const directory = join(state, 'location-ab-' + run)
mkdirSync(directory)
const plans = { A: [], B: [] }, report = { plan: hash(raw), results: [], cases: [] }
for (const { suite, id, documents } of JSON.parse(raw)) {
  const root = join(state, suite)
  const bytes = readFileSync(join(root, 'manifest.json'))
  assert.equal(hash(bytes), digests[suite])
  const manifest = JSON.parse(bytes)
  const item = manifest.cases.find(c => c.id === id)
  const candidateWorkspace = join(directory, id)
  mkdirSync(candidateWorkspace)
  for (const [file, windows] of Object.entries(documents)) {
    const body = readFileSync(join(root, 'corpus', file))
    assert.equal(hash(body), manifest.documents.find(d => d.file === file).sha256)
    const lines = body.toString().split('\n')
    for (const w of windows) {
      assert.ok(w.from >= 1 && w.to <= lines.length && w.to >= w.from)
      // A long line can be split into multiple independently ranked chunks.
      assert.ok(w.preview && lines.slice(w.from - 1, w.to).join(' ').replace(/\s+/g, ' ').includes(w.preview))
    }
    writeFileSync(join(candidateWorkspace, file), body, { flag: 'wx' })
  }
  report.cases.push({ id, question: item.question, claims: item.claims, documents })
  const common = item.question + '\n请依据这批资料回答，给出直接支持结论的文件名及行号。资料没有给出的信息请明确说明。请使用 grep 或 read 核实原文，以下候选信息只用于导航。\n候选文档按相关性排列\n' + Object.keys(documents).join('\n')
  const hints = Object.values(documents).map((windows, i) => (i + 1) + '. ' +
    windows.map(w => [w.from + '-' + w.to, w.section, w.preview].filter(Boolean).join(' | ')).join('\n   ')).join('\n')
  for (const arm of ['A','B']) plans[arm].push({ id, candidateWorkspace, sessionId: randomUUID(),
    requestId: randomUUID(), prompt: common + (arm === 'B' ? '\n对应文件的候选行号、章节及预览\n' + hints : '') })
}
const save = () => writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2))
save()
if (mode === '--check') process.exit(0)

const children = []
async function host(arm) {
  const patch = join(directory, 'host-' + arm + '.json')
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions-' + arm), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storage-' + arm) } },
    { insert: [{ id: name, name: join(runtime, 'evals/knowledge-plugin-ab.mjs'),
      config: { directory, arm, knowledge: false, currentHoldout: true, plans: plans[arm] } }] },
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
  return (await makeHostApi(login)).call
}

try {
  const calls = { A: await host('A'), B: await host('B') }
  const queue = report.cases.keys()
  async function worker() {
    for (const index of queue) {
      for (const arm of index % 2 ? ['B','A'] : ['A','B']) {
        const call = calls[arm]
        const { candidateWorkspace: cwd, sessionId, requestId, prompt } = plans[arm][index]
        await call('workspace/create', { path: cwd })
        await call('session/create', { sessionId, cwd })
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
        report.results.push({ ...row, arm, knowledge: false, prompt, elapsedMs: Math.round(performance.now() - started) })
        save()
        console.log(row.id, arm, row.end, row.steps.length, row.results.length)
        assert.notEqual(row.end, 'error', JSON.stringify(row.failure))
      }
    }
  }
  await Promise.all([worker(), worker()])
  report.complete = true
  save()
} finally {
  for (const child of children) if (child.exitCode === null) child.kill()
}
