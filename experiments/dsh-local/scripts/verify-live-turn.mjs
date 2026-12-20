import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const runtimeRoot = fileURLToPath(new URL('../', import.meta.url))
const logPath = join(runtimeRoot, '.state/web.stdout.log')
const reportPath = join(runtimeRoot, '.state/live-probe-check.json')
const origin = 'http://127.0.0.1:3080'
const marker = 'MEMORYHUB_PROBE_OK'
const report = { checkedAt: new Date().toISOString(), passed: false }

try {
  const log = readFileSync(logPath, 'utf8')
  const loginUrl = log.match(/dsh web: (http:\/\/127\.0\.0\.1:3080\/\?token=\S+)/)?.[1]
  assert.ok(loginUrl, 'No ready login URL in the local runtime log')
  const login = await fetch(loginUrl, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
  assert.equal(login.status, 303)
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  assert.ok(cookie, 'No browser authentication cookie')

  async function call(method, args, timeoutMs = 30000) {
    const response = await fetch(`${origin}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    assert.equal(response.status, 200, `${method} HTTP status`)
    const envelope = await response.json()
    if (!envelope.result.ok) throw new Error(`${method}: ${envelope.result.error.code}`)
    return envelope.result.value
  }

  const catalog = await call('session/modelCatalog', {})
  report.model = catalog.default
  const requestedId = `session-${randomUUID()}`
  const created = await call('session/create', { request: {
    cwd: join(runtimeRoot, 'test-workspace'), sessionId: requestedId,
  } })
  // Never send the diagnostic prompt into a reused user conversation.
  assert.equal(created.sessionId, requestedId, 'The Host reused another session; no prompt was sent')
  report.sessionId = created.sessionId
  await call('session/rename', { request: { sessionId: created.sessionId, title: 'MemoryHub EM-001 验收' } })
  const before = await call('session/state', { request: { sessionId: created.sessionId } })
  await call('session/prompt', { request: {
    requestId: randomUUID(), sessionId: created.sessionId, mode: 'queue',
    content: [{ type: 'text', text: `请只回复 ${marker}。不调用工具，不读取或修改文件。` }],
  } })
  console.log('Submitted one dedicated diagnostic turn using the configured model.')

  let settled
  for (let attempt = 0; attempt < 4; attempt++) {
    settled = await call('session/wait', { request: {
      sessionId: created.sessionId, afterSeq: before.cursor, maxMessages: 1, timeoutMs: 20000,
    } }, 25000)
    if (settled.reason !== 'timeout') break
    console.log('Waiting for the same diagnostic turn; no additional prompt submitted.')
  }
  assert.equal(settled.reason, 'idle', 'Diagnostic turn did not become idle')
  const events = settled.output.records.map(record => record.event ?? record)
  const reply = events.flatMap(event => event.data?.message?.content ?? [])
    .filter(block => block.type === 'text').map(block => block.text).join('').trim()
  report.replyMatched = reply === marker
  report.outputRecordShapes = settled.output.records.map(record => Object.keys(record))

  const prefix = '[memoryhub-turn-probe] turn-read '
  const observations = readFileSync(logPath, 'utf8').split(/\r?\n/)
    .filter(line => line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)))
    .filter(item => item.sessionId === created.sessionId)
  assert.equal(observations.length, 1, 'Expected exactly one Probe observation')
  report.observation = observations[0]
  assert.equal(report.observation.endReason, 'completed')
  assert.equal(report.observation.humanMessages, 1)
  assert.equal(report.observation.toolCalls, 0)
  assert.equal(report.replyMatched, true, 'Reply did not match the fixed marker')
  report.passed = true
} catch (error) {
  report.error = error.message
  process.exitCode = 1
} finally {
  // Keep only acceptance metadata here; original conversation stays in DSH.
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
}
