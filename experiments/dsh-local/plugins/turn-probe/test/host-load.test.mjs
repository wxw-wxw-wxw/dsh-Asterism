import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url))
const workspace = join(runtimeRoot, 'test-workspace')
mkdirSync(workspace, { recursive: true })

test('the published DSH CLI loads the absolute TypeScript plugin through an overlay', async t => {
  // A fresh home and OS-assigned port keep the user's running Web profile untouched.
  const stateRoot = join(runtimeRoot, '.state', `host-probe-${randomUUID()}`)
  const child = spawn(process.execPath, [
    join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', fileURLToPath(new URL('../probe.patch.yml', import.meta.url)),
    '--host', '127.0.0.1', '--port', '0', '--no-open',
  ], {
    cwd: workspace,
    env: { ...process.env, DSH_HOME: stateRoot, DSH_AGENTS_HOME: join(stateRoot, 'agents') },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const closed = new Promise(resolve => child.once('close', resolve))
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const timeout = setTimeout(() => rejectReady(new Error('DSH startup timed out')), 40000)
  t.after(async () => {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  function collect(data) {
    output += data.toString()
    if (output.includes('[memoryhub-turn-probe] loaded ')
      && /dsh web: http:\/\/127\.0\.0\.1:\d+/.test(output)) resolveReady()
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  child.once('error', rejectReady)
  closed.then(() => rejectReady(new Error('DSH exited before plugin startup completed')))

  try {
    await ready
    assert.ok(output.includes('[memoryhub-turn-probe] loaded '))
    assert.match(output, /dsh web: http:\/\/127\.0\.0\.1:\d+/)
  } catch (error) {
    // Startup generates a login URL even without any model credentials.
    const redacted = output.replace(/([?&]token=)[^\s"&]+/g, '$1[redacted]')
    throw new Error(`${error.message}\n${redacted.slice(-2000)}`, { cause: error })
  }
})
