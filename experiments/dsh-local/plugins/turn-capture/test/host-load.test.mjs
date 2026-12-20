import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { storageKey } from '../src/journal.ts'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))
const workspace = join(runtimeRoot, 'test-workspace')
mkdirSync(workspace, { recursive: true })

test('native DSH Host loads the capture plugin and refuses a project with recording disabled', async t => {
  let reads = 0
  const projectId = randomUUID()
  const backend = createServer((request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, `/projects/${projectId}`)
    reads++
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ id: projectId, root_path: workspace, capture_enabled: false, updated_at: 'revision-1' }))
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => {
    backend.closeAllConnections()
    return new Promise(resolve => backend.close(resolve))
  })
  const stateRoot = join(runtimeRoot, '.state', `capture-host-${randomUUID()}`)
  const captureRoot = join(stateRoot, 'capture')
  mkdirSync(stateRoot, { recursive: true })
  const patch = join(stateRoot, 'capture.patch.yml')
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'memoryhub-turn-capture',
    name: fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    config: { projectId, stateDirectory: captureRoot, backendUrl: `http://127.0.0.1:${backend.address().port}`, analyze: true },
  }] }]))
  const child = spawn(process.execPath, [join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open',
  ], { cwd: workspace, windowsHide: true,
    env: { ...process.env, DSH_HOME: stateRoot, DSH_AGENTS_HOME: join(stateRoot, 'agents') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let output = ''
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const timeout = setTimeout(() => rejectReady(new Error('Capture Host startup timed out')), 40000)
  t.after(async () => {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  function collect(data) {
    output += data.toString()
    if (output.includes('[memoryhub-turn-capture] loaded') && output.includes('[memoryhub-event-processor] loaded')
      && output.includes('"state":"disabled"')
      && /dsh web: http:\/\/127\.0\.0\.1:\d+/.test(output)) resolveReady()
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  child.once('error', rejectReady)
  closed.then(() => rejectReady(new Error('Capture Host exited before readiness')))
  try {
    await ready
    assert.ok(reads > 0)
    assert.equal(existsSync(join(captureRoot, storageKey(projectId), 'state.json')), false)
  } catch (error) {
    const redacted = output.replace(/([?&]token=)[^\s"&]+/g, '$1[redacted]')
    throw new Error(`${error.message}\n${redacted.slice(-2200)}`, { cause: error })
  }
})
