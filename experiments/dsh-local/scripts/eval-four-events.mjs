import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { targeted: { type: 'boolean', default: false } } })
const maximumLogicalCalls = values.targeted ? 2 : 5

const root = fileURLToPath(new URL('../', import.meta.url))
const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
const directory = join(root, '.state', `${values.targeted ? 'live-two-corrections' : 'live-four-events'}-${randomUUID()}`)
mkdirSync(directory)
const children = []
function launch(executable, args, options) {
  const child = spawn(executable, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.done = new Promise(resolve => child.once('close', resolve))
  child.stderr.on('data', () => {})
  children.push(child)
  return child
}
function waitOutput(child, match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Isolated service startup timed out')), 40000)
    let output = ''
    function collect(data) {
      output += data.toString()
      const found = output.match(match)
      if (found) { clearTimeout(timer); resolve(found) }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.done.then(() => { clearTimeout(timer); reject(new Error('Isolated service exited during startup')) })
  })
}
try {
  let origin = 'http://127.0.0.1:1'
  if (!values.targeted) {
    const p = spawnSync(join(backend, '.venv/Scripts/python.exe'), ['-c',
      'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
    assert.equal(p.status, 0, 'Backend environment is unavailable')
    const [python, packages] = JSON.parse(p.stdout)
    const api = launch(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], {
      cwd: backend, env: { ...process.env, PYTHONPATH: packages,
        MEMORYHUB_DATABASE_URL: `sqlite:///${join(directory, 'evaluation.db').replaceAll('\\', '/')}` },
    })
    origin = (await waitOutput(api, /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/))[1]
  }
  const patch = join(directory, 'eval.patch.yml')
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'memoryhub-four-events-eval',
    name: join(root, 'evals/live-four-events.ts'), config: { directory, backendUrl: origin,
      ...(values.targeted ? { mode: 'targeted' } : {}) } }] }]))
  const host = launch(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: join(root, 'test-workspace'), env: { ...process.env, DSH_HOME: join(root, '.state'), DSH_AGENTS_HOME: join(root, '.state/agents') },
  })
  host.stdout.on('data', chunk => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line.startsWith('[memoryhub-eval]')) console.log(line)
  })
  await waitOutput(host, /dsh web: http:\/\/127\.0\.0\.1:\d+/)
  writeFileSync(join(directory, 'execute.json'), JSON.stringify({ maximumLogicalCalls }), { flag: 'wx' })
  const reportPath = join(directory, 'report.json')
  console.log(JSON.stringify({ reportPath, maximumLogicalCalls }))
  const deadline = Date.now() + 220000
  let completed = false
  while (Date.now() < deadline) {
    if (existsSync(reportPath)) {
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (report.state !== 'running') {
        console.log(JSON.stringify({ state: report.state, callsStarted: report.callsStarted, route: report.route,
          checks: report.mechanicalChecks, failure: report.failure ? { key: report.failure.key,
            finish: report.failure.telemetry?.finish, message: report.failure.message } : null }))
        completed = true
        break
      }
    }
    if (host.exitCode !== null) throw new Error('Evaluation Host exited')
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  if (!completed) throw new Error('Evaluation deadline reached; no automatic retry')
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await child.done
  }
}
