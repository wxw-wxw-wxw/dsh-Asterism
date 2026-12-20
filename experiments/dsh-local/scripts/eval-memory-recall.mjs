import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { fixture } from '../evals/memory-recall.mjs'

const { values } = parseArgs({ options: { live: { type: 'boolean', default: false }, 'run-id': { type: 'string' },
  'manual-package': { type: 'boolean', default: false }, reranked: { type: 'boolean', default: false },
  'agent-only': { type: 'boolean', default: false }, 'reject-conflict': { type: 'boolean', default: false },
  'rerank-first': { type: 'boolean', default: false }, 'compaction-compare': { type: 'boolean', default: false },
  'cross-session': { type: 'boolean', default: false }, 'memoryhub-only': { type: 'boolean', default: false } } })
const compare = values['compaction-compare']
const crossSession = values['cross-session']
if (values['memoryhub-only'] && !crossSession) throw new Error('--memoryhub-only requires --cross-session')
if ([values.reranked, values['manual-package'], compare, crossSession].filter(Boolean).length > 1) throw new Error('Select one evaluation case')
if (values['agent-only'] && (!values.reranked || !values.live)) throw new Error('--agent-only requires --reranked and --live')
if (values['reject-conflict'] && (!values.reranked || values['agent-only'])) throw new Error('--reject-conflict requires --reranked and selects its own task')
if (values['rerank-first'] && !values['reject-conflict']) throw new Error('--rerank-first requires --reject-conflict')
if (values.live && !values['run-id']) throw new Error('Live mode requires an explicit --run-id; no dispatch occurred')
const runId = values['run-id'] ?? randomUUID()
assert.match(runId, /^[A-Za-z0-9-]{1,64}$/)
const root = fileURLToPath(new URL('../', import.meta.url))
const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
const suite = crossSession ? 'cross-session-recall' : compare ? 'compaction-compare' : values.reranked ? 'reranked-recall'
  : values['manual-package'] ? 'manual-package-agent' : 'memory-recall'
const directory = join(root, '.state', `${suite}-${runId}`)
const vectorEnv = {}
if (compare || crossSession) vectorEnv.MEMORYHUB_CHROMA_PATH = ''
if (values.reranked) {
  const cached = join(root, '.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots')
  const [revision] = readdirSync(cached, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  assert.ok(revision, 'The existing local embedding snapshot is required')
  Object.assign(vectorEnv, { HF_HUB_OFFLINE: '1', MEMORYHUB_CHROMA_PATH: join(directory, 'chroma'),
    MEMORYHUB_EMBEDDING_MODEL: 'BAAI/bge-small-zh-v1.5', MEMORYHUB_EMBEDDING_REVISION: revision,
    MEMORYHUB_EMBEDDING_MODEL_DIR: join(cached, revision), MEMORYHUB_RERANK_MIN_SCORE: '0.581' })
}
// Existing run ids fail before any process/model starts. Never silently retry a paid run.
mkdirSync(directory)
const children = []
function launch(executable, args, options) {
  const child = spawn(executable, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.done = new Promise(resolve => child.once('close', resolve))
  child.stderr.on('data', () => {})
  children.push(child)
  return child
}
function ready(child, pattern) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Isolated startup timed out')), 40000)
    let output = ''
    function collect(data) {
      output += data.toString()
      const match = output.match(pattern)
      if (match) { clearTimeout(timer); resolve(match) }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.done.then(() => { clearTimeout(timer); reject(new Error('Isolated process exited during startup')) })
  })
}
try {
  const interpreter = values.reranked ? join(root, '.state/em014-b/venv/Scripts/python.exe') : join(backend, '.venv/Scripts/python.exe')
  const p = spawnSync(interpreter, ['-c',
    'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
  assert.equal(p.status, 0, 'Backend environment unavailable')
  const [python, packages] = JSON.parse(p.stdout)
  const api = launch(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
    cwd: backend, env: { ...process.env, ...vectorEnv, PYTHONPATH: packages,
      MEMORYHUB_DATABASE_URL: `sqlite:///${join(directory, 'evaluation.db').replaceAll('\\', '/')}` },
  })
  const origin = (await ready(api, /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/))[1]
  const patch = join(directory, 'eval.patch.yml')
  const overlay = [{ insert: [{ id: 'memoryhub-memory-recall-eval',
    name: join(root, crossSession ? 'evals/cross-session-recall.ts' : compare ? 'evals/compaction-compare.ts'
      : values.reranked ? 'evals/live-reranked-recall.ts' : 'evals/live-memory-recall.ts'),
    config: { directory, backendUrl: origin, live: values.live, memoryhubOnly: values['memoryhub-only'],
      manualPackage: values['manual-package'], agentOnly: values['agent-only'], rejectConflict: values['reject-conflict'],
      rerankFirst: values['rerank-first'] } }] }]
  if (compare) overlay.push(
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
    { id: 'compaction-basic', disabled: false, config: {
      thresholdRatio: 0.005, retainTokens: 900, headroomTokens: 0, maxTokens: 1500, compactionRetries: 0, maxOverflowRetries: 0,
    } },
  )
  if (crossSession) overlay.push(
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storages') } },
    { insert: [{ id: 'eval-native-session-tools', name: '@deepseek-ai/dsh-tool-session-query' }] },
  )
  writeFileSync(patch, JSON.stringify(overlay))
  const host = launch(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: join(root, 'test-workspace'), env: { ...process.env,
      DSH_HOME: values.live ? join(root, '.state') : join(directory, 'offline-home'),
      DSH_AGENTS_HOME: values.live ? join(root, '.state/agents') : join(directory, 'offline-agents') },
  })
  host.stdout.on('data', chunk => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line.startsWith('[memoryhub-recall-eval]')) console.log(line)
  })
  await ready(host, /dsh web: http:\/\/127\.0\.0\.1:\d+/)
  writeFileSync(join(directory, 'execute.json'), JSON.stringify({ maximumLogicalCalls: fixture.maximumLogicalCalls }), { flag: 'wx' })
  const reportPath = join(directory, 'report.json')
  console.log(JSON.stringify({ reportPath, mode: values.live ? 'live' : 'offline-fixture' }))
  const deadline = Date.now() + (compare || crossSession ? 300000 : fixture.deadlineMs + 45000)
  let report
  while (Date.now() < deadline) {
    if (existsSync(reportPath)) {
      const latest = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (['complete', 'failed'].includes(latest.state)) { report = latest; break }
    }
    if (host.exitCode !== null) throw new Error('Evaluation Host exited')
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  assert.ok(report, 'Evaluation deadline; no automatic rerun')
  console.log(JSON.stringify({ state: report.state, callsStarted: report.callsStarted, route: report.route,
    checks: report.checks, failure: report.failure, stopReason: report.stopReason,
    ...(compare || crossSession ? { arms: report.arms?.map(({ name, metrics, checks }) => ({ name, metrics, checks })) } : {}) }))
  if (report.state !== 'complete' || !report.mechanicalPass) process.exitCode = 1
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await child.done
  }
}
