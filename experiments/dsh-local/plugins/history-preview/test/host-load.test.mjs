import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('native Host loads explicit preview plugin and a disabled project causes no history reads', async t => {
  const runtime = fileURLToPath(new URL('../../../', import.meta.url)), id = randomUUID()
  const directory = join(runtime, '.state', 'preview-host-' + id)
  mkdirSync(directory)
  let reads = 0
  const server = createServer((request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, '/projects/' + id)
    reads++
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ id, root_path: directory, capture_enabled: false }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const patch = join(directory, 'preview.patch.yml')
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'memoryhub-history-preview',
    name: fileURLToPath(new URL('../src/index.mjs', import.meta.url)), config: { projectId: id,
      planFile: join(directory, 'explicit-plan-not-created.json'), backendUrl: 'http://127.0.0.1:' + server.address().port } }] }]))
  const child = spawn(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: directory, DSH_AGENTS_HOME: join(directory, 'agents') } })
  const closed = new Promise(resolve => child.once('close', resolve))
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Preview Host timed out')), 30000)
    t.after(() => clearTimeout(timer))
    let output = ''
    const collect = bytes => {
      output += bytes
      if (output.includes('[memoryhub-history-preview]') && /dsh web: http:\/\/127\.0\.0\.1:\d+/.test(output) && reads > 0) resolve()
    }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    child.once('error', reject)
    closed.then(() => reject(new Error('Preview Host exited')))
  })
  assert.ok(reads > 0)
})
