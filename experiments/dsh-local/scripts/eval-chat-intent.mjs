import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
if (!/^[A-Za-z0-9-]{1,64}$/.test(values['run-id'] ?? '')) throw new Error('Provide a new --run-id for the nine live classification calls')
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = join(root, '.state', `live-chat-intent-${values['run-id']}`)
// An existing directory rejects the same run id before any model can be called again.
mkdirSync(directory)
const patch = join(directory, 'eval.patch.yml')
writeFileSync(patch, JSON.stringify([
  { id: 'llm-retry', disabled: true },
  { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
  { insert: [{ id: 'memoryhub-chat-intent-eval', name: join(root, 'evals/live-chat-intent.ts'), config: { directory } }] },
]))

const host = spawn(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
  'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
  cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, DSH_HOME: join(root, '.state'), DSH_AGENTS_HOME: join(root, '.state/agents') },
})
const closed = new Promise(resolve => host.once('close', resolve))
const controller = new AbortController()
const cancel = () => controller.abort()
process.once('SIGINT', cancel)
process.once('SIGTERM', cancel)
try {
  let ready = false, buffer = ''
  function receive(chunk) {
    buffer += chunk.toString()
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop()
    for (const line of lines) {
      if (/^dsh web: http:\/\/127\.0\.0\.1:\d+/.test(line)) ready = true
      if (line.startsWith('[memoryhub-chat-intent-eval]')) console.log(line)
    }
  }
  host.stdout.on('data', receive)
  host.stderr.on('data', () => {})
  let spawnFailed = false
  host.once('error', () => { spawnFailed = true })
  async function waitFor(read, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const result = read()
      if (result) return result
      if (spawnFailed || host.exitCode !== null || host.signalCode !== null) throw new Error('DSH stopped during evaluation')
      await delay(200, undefined, { signal: controller.signal })
    }
    throw new Error('DSH evaluation deadline reached')
  }
  await waitFor(() => ready, 40000)
  writeFileSync(join(directory, 'execute.json'), '{}', { flag: 'wx' })
  const reportPath = join(directory, 'report.json')
  const report = await waitFor(() => {
    if (!existsSync(reportPath)) return null
    const result = JSON.parse(readFileSync(reportPath, 'utf8'))
    return result.state === 'running' ? null : result
  }, 50000)
  console.log(JSON.stringify({ reportPath, state: report.state, callsStarted: report.callsStarted, route: report.route,
    classificationEffort: report.classificationEffort, failure: report.failure, failureAt: report.failureAt }))
  if (report.state !== 'complete') process.exitCode = 1
} finally {
  process.off('SIGINT', cancel)
  process.off('SIGTERM', cancel)
  if (host.exitCode === null && host.signalCode === null) host.kill()
  await closed
}
