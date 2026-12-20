import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))

test('published DSH Host loads optional memory tools without capture or a model request', async t => {
  const root = join(runtimeRoot, '.state', `memory-host-${randomUUID()}`)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const patch = join(root, 'memory.patch.yml')
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'memoryhub-memory-tools',
    name: fileURLToPath(new URL('../src/index.ts', import.meta.url)), config: { projectId: randomUUID() },
  }] }]))
  const child = spawn(process.execPath, [join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: root, DSH_AGENTS_HOME: join(root, 'agents') },
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let output = ''
  let rejectReady
  const ready = new Promise((resolve, reject) => {
    rejectReady = reject
    function collect(data) {
      output += data.toString()
      if (output.includes('[memoryhub-memory-tools] loaded') && /dsh web: http:\/\/127\.0\.0\.1:\d+/.test(output)) resolve()
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', reject)
    closed.then(() => reject(new Error('Temporary Host exited before readiness')))
  })
  const timer = setTimeout(() => rejectReady(new Error('Memory Host startup timed out')), 40000)
  t.after(async () => {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  try {
    await ready
    assert.ok(!output.includes('[memoryhub-turn-capture] loaded'))
    assert.ok(!output.includes('[memoryhub-event-processor] loaded'))
  } catch (error) {
    throw new Error(error.message + '\n' + output.replace(/([?&]token=)[^\s"&]+/g, '$1[redacted]').slice(-2000))
  }
})
