import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { maxInputBytes, maxOutputTokens, recover, retryInput } from '../plugins/memory-tools/src/knowledge-finalization-core.mjs'
export { markerOnly, purpose, recover, retryInput } from '../plugins/memory-tools/src/knowledge-finalization-core.mjs'

export const name = 'asterism-knowledge-final-reply-retry'
export const inject = ['llm', 'agentDefaultModel', 'deepseekAccount']
const route = { provider: 'deepseek-account', model: 'deepseek-flash' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const replayCases = [
  ['query-hint-v1', 'f-i02', 'A', 'complete-evidence'],
  ['keyword-ranking-transfer-v1', 'f-x03', 'B', 'partial-evidence'],
  ['combined-independent-v1', 'f-g03', 'B', 'irrelevant-evidence'],
  ['combined-independent-v1', 'f-i10', 'A', 'unknown-deployment-value'],
  ['keyword-ranking-transfer-v1', 'f-p03', 'B', 'normal-control'],
]
function localFixtures(root, snapshot, auditFile) {
  const manifest = JSON.parse(readFileSync(join(snapshot, 'manifest.json'), 'utf8'))
  const audit = JSON.parse(readFileSync(auditFile, 'utf8'))
  const documents = new Map(manifest.documents.map(doc => [doc.file, doc.sha256]))
  return replayCases.map(([archive, id, arm, category]) => {
    const bytes = readFileSync(join(root, '.state', `knowledge-plugin-ab-${archive}`, 'report.json'))
    assert.equal(sha(bytes), audit.runs[archive].sha256)
    const report = JSON.parse(bytes)
    assert.deepEqual(report.model, [route.provider, route.model])
    assert.deepEqual(report.manifest.documents, manifest.documents)
    const row = report.results.find(item => item.id === id && item.arm === arm)
    const item = manifest.cases.find(item => item.id === id && item.split === 'development')
    assert.ok(item && row)
    const input = retryInput(row, item.question)
    assert.equal(Boolean(input), category !== 'normal-control')
    for (const passage of input?.passages ?? []) {
      assert.match(passage.file, /^[a-z0-9.-]+\.md$/)
      assert.equal(sha(readFileSync(join(snapshot, 'corpus', passage.file))), documents.get(passage.file))
    }
    return { id, category, claims: item.claims, original: row.answer, input, archive, arm }
  })
}

export function apply(ctx, { directory, plan }) {
  const lifetime = new AbortController()
  const maxRequests = plan.filter(item => item.input).length
  assert.ok(maxRequests <= 4)
  const report = { state: 'ready', model: route, maxOutputTokens, maxInputBytes, maxRequests, requests: 0, rows: [] }
  const save = () => atomicJson(join(directory, 'report.json'), report)
  const run = async () => {
    try {
      const selected = ctx.agentDefaultModel.currentSelection()
      assert.deepEqual([selected?.provider, selected?.model], [route.provider, route.model])
      const state = await ctx.deepseekAccount.getState()
      let providerUnavailable = state.status !== 'credential-stored'
      if (providerUnavailable) report.failureCode = 'ACCOUNT_SIGN_IN_REQUIRED'
      for (const { input, ...fixture } of plan) {
        const row = { ...fixture, attempted: Boolean(input) && !providerUnavailable }
        report.rows.push(row)
        if (row.attempted) {
          assert.ok(report.requests < report.maxRequests)
          report.requests++
          const started = performance.now()
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(45000)])
          try { row.retry = await recover(ctx.llm, route, input, signal) }
          catch { row.retry = { status: signal.aborted ? 'aborted' : 'failed' } }
          row.elapsedMs = Math.round(performance.now() - started)
          row.passages = input.passages.map(({ text, ...source }) => ({ ...source, bodySha256: sha(text) }))
          providerUnavailable = ['error', 'failed', 'aborted'].includes(row.retry.status)
        } else if (input) {
          row.retry = { status: 'skipped_after_provider_error' }
        }
        save()
      }
      report.state = providerUnavailable ? 'provider_blocked' : 'complete'
    } catch (error) { report.state = 'failed'; report.failure = error.message }
    finally { save() }
  }
  const timer = setInterval(() => {
    if (!existsSync(join(directory, 'execute'))) return
    clearInterval(timer)
    void run()
  }, 100)
  timer.unref()
  save()
  ctx.effect(() => () => { clearInterval(timer); lifetime.abort() })
}

async function main(id, snapshot, live, caseId) {
  assert.match(id, /^[a-z0-9-]{1,64}$/)
  const root = fileURLToPath(new URL('../', import.meta.url))
  const directory = join(root, '.state', 'knowledge-final-reply-' + id)
  const audit = fileURLToPath(new URL('../../../evals/results/asterism-knowledge-final-reply-trace-audit-2026-11-17.json', import.meta.url))
  const fixtures = localFixtures(root, snapshot, audit)
  if (caseId) assert.ok(fixtures.some(item => item.id === caseId && item.input), 'Unknown abnormal replay case')
  const plan = caseId ? fixtures.filter(item => item.id === caseId || item.category === 'normal-control') : fixtures
  // Verify each archived body and line range against the actual Knowledge splitter before any provider call.
  const evidence = plan.flatMap(item => item.input?.passages ?? [])
  const verified = spawnSync('python', ['-c', [
    'import json, sys', 'from pathlib import Path', 'from app.services.knowledge import split_document',
    'for hit in json.load(sys.stdin):',
    '    source = (Path(sys.argv[1]) / hit["file"]).read_bytes().decode()',
    '    part = list(split_document(source, markdown=True))[hit["chunk"] - 1]',
    '    assert (part.start_line, part.end_line, part.text) == (hit["from"], hit["to"], hit["text"])',
  ].join('\n'), join(snapshot, 'corpus')], { cwd: fileURLToPath(new URL('../../../backend/', import.meta.url)),
    input: JSON.stringify(evidence), env: { ...process.env, PYTHONUTF8: '1' }, windowsHide: true })
  assert.equal(verified.status, 0, 'Frozen evidence did not match the Knowledge splitter')
  if (!live) {
    console.log(JSON.stringify({ verifiedPassages: evidence.length, modelRequests: 0, eligible: plan.filter(item => item.input).length }))
    return
  }
  mkdirSync(directory)
  const patch = join(directory, 'patch.json')
  writeFileSync(patch, JSON.stringify([{ id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storage') } },
    { insert: [{ id: name, name: fileURLToPath(import.meta.url), config: { directory, plan } }] }]))
  const child = spawn(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web', '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: join(snapshot, 'corpus'),
    env: { ...process.env, DSH_HOME: join(root, '.state'), DSH_AGENTS_HOME: join(directory, 'agents') }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] })
  const done = new Promise((closed, failed) => { child.once('close', closed); child.once('error', failed) })
  let hostReady = false, hostOutput = ''
  const observe = chunk => {
    if (hostReady) return
    // Check local HTTP readiness without logging the URL's bootstrap credential.
    hostOutput = (hostOutput + chunk.toString()).slice(-4096)
    hostReady = /dsh web: http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.test(hostOutput)
    if (hostReady) hostOutput = ''
  }
  child.stdout.on('data', observe)
  child.stderr.on('data', observe)
  try {
    const result = join(directory, 'report.json')
    let triggered = false
    for (const deadline = Date.now() + 240000; Date.now() < deadline; await delay(500)) {
      if (child.exitCode !== null) throw new Error('Isolated host exited early')
      if (!hostReady || !existsSync(result)) continue
      if (!triggered) {
        writeFileSync(join(directory, 'execute'), '', { flag: 'wx' })
        triggered = true
      }
      const report = JSON.parse(readFileSync(result, 'utf8'))
      if (report.state === 'failed') throw new Error(report.failure)
      if (report.state === 'complete' || report.state === 'provider_blocked') {
        console.log(JSON.stringify({ requests: report.requests, rows: report.rows.map(row => [row.id, row.retry?.status ?? 'untouched']) }))
        if (report.state === 'provider_blocked') process.exitCode = 1
        return
      }
    }
    throw new Error('Isolated retry trial did not finish in time')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await done
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.ok(['--check', '--live'].includes(process.argv[4]))
  await main(process.argv[2], resolve(process.argv[3]), process.argv[4] === '--live', process.argv[5])
}
