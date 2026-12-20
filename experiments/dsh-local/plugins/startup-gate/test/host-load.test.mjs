import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { patchRuntime, patchWriterProof } from '../../../native-patches/request-pause.mjs'

const runtime = fileURLToPath(new URL('../../../', import.meta.url))
const skip = patchRuntime().targets.every(target => target.state === 'original') ? 'Requires the optional native request-pause patch' : false

for (const mode of ['gate', 'missing', 'execute']) {
  const enabled = mode !== 'missing', execute = mode === 'execute'
  const unavailableWriter = execute && !skip && patchWriterProof().targets.some(target => target.state !== 'patched')
  const label = { gate: 'waits for the startup gate', missing: 'refuses to boot without the required gate service',
    execute: 'loads the execution plugin only after startup recovery is ready' }[mode]
  test(`real Web Host ${label}`, { skip: skip || unavailableWriter, timeout: 50000 }, async t => {
    const directory = join(runtime, '.state', 'startup-gate-host-' + randomUUID())
    mkdirSync(directory)
    const projectId = randomUUID(), sessionId = 'session-' + randomUUID(), reads = []
    const backend = createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1')
      reads.push([request.method, url.pathname, url.searchParams.get('session_id')])
      response.setHeader('Content-Type', 'application/json')
      if (url.pathname === `/projects/${projectId}`) {
        response.end(JSON.stringify({ id: projectId, root_path: directory, capture_enabled: false }))
      } else {
        response.end(JSON.stringify({ project_id: projectId, session_id: sessionId, pause: execute ? null : {
          project_id: projectId, session_id: sessionId, operation_id: randomUUID(),
          reason_code: 'replacement_unresolved', created_at: '2026-11-09T00:00:00Z',
        } }))
      }
    })
    backend.listen(0, '127.0.0.1'); await once(backend, 'listening')
    t.after(() => { backend.closeAllConnections(); return new Promise(resolve => backend.close(resolve)) })
    const patch = join(directory, 'gate.patch.yml')
    const rows = [{ id: 'agent-loop', inject: ['memoryhubStartupGate'] }]
    const backendUrl = 'http://127.0.0.1:' + backend.address().port
    if (enabled) rows.unshift({ insert: [{ id: 'memoryhub-startup-gate', name: fileURLToPath(new URL('../src/index.mjs', import.meta.url)),
      config: { projectId, rootPath: directory, backendUrl, recover: execute, timeoutMs: 7000 } }] })
    if (execute) {
      const planFile = join(directory, 'plan.json')
      writeFileSync(planFile, JSON.stringify({ version: 1, project_id: projectId, sessions: [] }))
      rows.push({ insert: [{ id: 'memoryhub-history-preview',
        name: fileURLToPath(new URL('../../history-preview/src/index.mjs', import.meta.url)),
        inject: ['memoryhubHistoryRecovery'], config: { projectId, backendUrl, planFile, execute: true } }] })
    }
    writeFileSync(patch, JSON.stringify(rows))
    const child = spawn(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
      'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
      cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DSH_HOME: directory, DSH_AGENTS_HOME: join(directory, 'agents'), DSH_TELEMETRY_DISABLED: '1' },
    })
    const closed = new Promise(resolve => child.once('close', resolve))
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed })
    let output = ''
    const ready = Promise.withResolvers()
    const timer = setTimeout(() => ready.reject(new Error('Startup gate Web Host did not start')), 35000)
    t.after(() => clearTimeout(timer))
    const collect = data => {
      output += data.toString()
      const url = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)?.[1]
      if (url) ready.resolve(url)
    }
    child.stdout.on('data', collect); child.stderr.on('data', collect); child.once('error', ready.reject)
    closed.then(() => ready.reject(new Error('Startup gate Web Host exited before readiness')))
    try {
      if (!enabled) {
        await assert.rejects(ready.promise, /exited before readiness/)
        assert.notEqual(child.exitCode, 0)
        assert.match(output, /agent-loop \(required\)\s+memoryhubStartupGate/)
        assert.deepEqual(reads, [])
        return
      }
      const loginUrl = await ready.promise, origin = new URL(loginUrl).origin
      const login = await fetch(loginUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      assert.equal(login.status, 303)
      const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
      const response = await fetch(`${origin}/api/session/create`, { method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
        body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'session/create',
          payload: { args: { request: { cwd: directory, sessionId } } } }) })
      assert.equal(response.status, 200)
      const { result } = await response.json()
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.value.sessionId, sessionId)
      const gatePath = `/projects/${projectId}/operations/request-gate`
      if (execute) {
        assert.deepEqual(reads.filter(row => row[1] === gatePath), [['GET', gatePath, sessionId]])
        assert.ok(output.includes('"previewOnly":false'))
      } else {
        assert.deepEqual(reads, [['GET', `/projects/${projectId}`, null], ['GET', gatePath, sessionId]])
        assert.ok(output.includes('"state":"paused"'))
      }
    } catch (error) {
      const redacted = output.replace(/([?&]token=)[^\s"&]+/g, '$1[redacted]')
      throw new Error(`${error.message}\n${redacted.slice(-2400)}`, { cause: error })
    }
  })
}
