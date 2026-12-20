import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { sha256 } from '../evals/memory-recall.mjs'

const runtime = fileURLToPath(new URL('../', import.meta.url))
const root = fileURLToPath(new URL('../../../', import.meta.url))
const { positionals, values } = parseArgs({ allowPositionals: true,
  options: { 'answer-only-final': { type: 'string' }, 'fixture-snapshot': { type: 'string' }, 'event-source-batch': { type: 'boolean' },
    'compact-final': { type: 'boolean' }, 'paired-final-fixture': { type: 'string' }, 'recall-value-fixture': { type: 'string' },
    'recall-stop-guidance': { type: 'boolean' }, 'recall-source-batch': { type: 'boolean' }, 'recall-other-turns': { type: 'boolean' },
    'recall-query-first': { type: 'boolean' }, 'recall-candidate-turn': { type: 'boolean' }, 'recall-candidate-answer': { type: 'boolean' },
    'recall-source-dedup': { type: 'boolean' }, 'recall-read-progress': { type: 'boolean' },
    'recall-native-baseline': { type: 'boolean' }, 'recall-semantic-slots': { type: 'boolean' },
    case: { type: 'string', multiple: true } } })
const [runId, offlinePath, destination, interruptedPath] = positionals
assert.ok(positionals.length <= 4)
assert.match(runId ?? '', /^[A-Za-z0-9-]{1,64}$/, 'Use a new explicit run ID before any live calls')
assert.ok(offlinePath && destination, 'Provide a passing offline report and a new live report path')
const reportOutput = resolve(destination)
assert.ok(!existsSync(reportOutput), 'Live report already exists')
const gateFixture = join(root, 'evals/cases/asterism-event-recall-v1.json')
const pairedFinal = Boolean(values['paired-final-fixture']), recallValue = Boolean(values['recall-value-fixture'])
const recallStopGuidance = Boolean(values['recall-stop-guidance'])
const recallSourceBatch = Boolean(values['recall-source-batch'])
const recallOtherTurns = Boolean(values['recall-other-turns'])
const recallQueryFirst = Boolean(values['recall-query-first'])
const recallCandidateTurn = Boolean(values['recall-candidate-turn'])
const recallCandidateAnswer = Boolean(values['recall-candidate-answer'])
const recallSourceDedup = Boolean(values['recall-source-dedup'])
const recallReadProgress = Boolean(values['recall-read-progress'])
const recallNativeBaseline = Boolean(values['recall-native-baseline'])
const recallSemanticSlots = Boolean(values['recall-semantic-slots'])
assert.ok(!(pairedFinal && recallValue), 'Select one paired evaluation mode')
const alternateRecallModes = [recallStopGuidance, recallSourceBatch, recallOtherTurns, recallQueryFirst, recallCandidateTurn,
  recallCandidateAnswer, recallSourceDedup, recallReadProgress, recallNativeBaseline, recallSemanticSlots].filter(Boolean).length
assert.ok(recallValue || !alternateRecallModes && !values.case, 'Recall experiments and case selection require a recall value fixture')
assert.ok(alternateRecallModes <= 1, 'Change one recall behavior per pair')
const alternatePath = values['paired-final-fixture'] ?? values['recall-value-fixture']
const alternateFixture = alternatePath && resolve(alternatePath)
const fixtureText = readFileSync(alternateFixture || gateFixture, 'utf8')
const fixture = JSON.parse(fixtureText), offline = JSON.parse(readFileSync(offlinePath, 'utf8'))
assert.equal(offline.fixture_sha256, sha256(readFileSync(gateFixture, 'utf8')))
assert.equal(offline.summary.offline_pass, true, 'The offline gate must pass before dispatch')
assert.equal(offline.search_implementation_sha256, sha256(readFileSync(join(root, 'backend/app/services/library_event_search.py'), 'utf8')))
if (!recallValue) {
  assert.equal(fixture.live_requests_per_arm, 4)
  assert.equal(fixture.live_case_ids.length, pairedFinal ? 8 : 10)
}
assert.ok(fixture.live_case_ids.length > 0)
assert.equal(new Set(fixture.live_case_ids).size, fixture.live_case_ids.length)
const caseIds = values.case ?? fixture.live_case_ids
assert.equal(new Set(caseIds).size, caseIds.length)
assert.ok(caseIds.every(id => fixture.live_case_ids.includes(id)), 'Select cases from the frozen fixture')
assert.ok(!alternateFixture || fixture.route?.provider && fixture.route?.model)
const baselinePath = values['answer-only-final']
const baselineText = baselinePath && readFileSync(baselinePath, 'utf8')
const baseline = baselineText && JSON.parse(baselineText)
const semanticSlotsByArm = { 'semantic-two': 2, 'semantic-three': 3 }
const armNames = recallSemanticSlots ? Object.keys(semanticSlotsByArm) : baseline || alternateFixture ? ['hybrid'] : ['literal', 'hybrid']
const snapshot = values['fixture-snapshot'] && resolve(values['fixture-snapshot'])
assert.ok(!snapshot || baseline || alternateFixture, 'Archive snapshot requires a shared hybrid fixture')
assert.ok(!recallSemanticSlots || snapshot, 'Semantic slot comparison requires the same archived snapshot in both arms')
assert.ok(!values['event-source-batch'] || baseline, 'The source batch requires a same-model final-answer control')
assert.ok(!values['compact-final'] || values['event-source-batch'], 'A compact final answer requires a source-batch control')
assert.ok(!alternateFixture || !baseline && !values['event-source-batch'] && !values['compact-final'])
const answerOnly = Boolean(baseline || pairedFinal), sourceBatch = Boolean(values['event-source-batch'] || pairedFinal)
const requestsPerArm = recallValue ? undefined : fixture.live_requests_per_arm
const budget = requestsPerArm === undefined ? undefined : caseIds.length * (pairedFinal ? 2 : armNames.length) * requestsPerArm
if (baseline) {
  assert.equal(baseline.state, 'complete')
  assert.equal(baseline.fixtureSha256, offline.fixture_sha256)
  assert.ok(baseline.route?.provider && baseline.route?.model)
  assert.deepEqual(baseline.rows.filter(row => row.arm === 'hybrid').map(row => row.case.id).sort(), fixture.live_case_ids.toSorted())
  assert.equal(Boolean(baseline.answerOnlyFinal), Boolean(values['event-source-batch']))
  assert.equal(Boolean(baseline.eventSourceBatch), Boolean(values['compact-final']))
  assert.ok(!baseline.compactFinal)
}
const interrupted = interruptedPath ? JSON.parse(readFileSync(interruptedPath, 'utf8')) : undefined
if (interrupted) {
  assert.equal(interrupted.fixtureSha256, sha256(fixtureText))
  assert.equal(interrupted.state, 'failed')
  assert.equal(Boolean(interrupted.answerOnlyFinal), answerOnly)
  assert.equal(Boolean(interrupted.eventSourceBatch), sourceBatch)
  assert.equal(Boolean(interrupted.pairedFinal), pairedFinal)
  assert.equal(Boolean(interrupted.recallValue), recallValue)
  assert.equal(Boolean(interrupted.recallStopGuidance), recallStopGuidance)
  assert.equal(Boolean(interrupted.recallSourceBatch), recallSourceBatch)
  assert.equal(Boolean(interrupted.recallOtherTurns), recallOtherTurns)
  assert.equal(Boolean(interrupted.recallQueryFirst), recallQueryFirst)
  assert.equal(Boolean(interrupted.recallCandidateTurn), recallCandidateTurn)
  assert.equal(Boolean(interrupted.recallCandidateAnswer), recallCandidateAnswer)
  assert.equal(Boolean(interrupted.recallSourceDedup), recallSourceDedup)
  assert.equal(Boolean(interrupted.recallReadProgress), recallReadProgress)
  assert.equal(Boolean(interrupted.recallNativeBaseline), recallNativeBaseline)
  assert.equal(Boolean(interrupted.recallSemanticSlots), recallSemanticSlots)
  assert.deepEqual(interrupted.caseIds ?? fixture.live_case_ids, caseIds)
  assert.equal(Boolean(interrupted.compactFinal), Boolean(values['compact-final']))
  if (baseline) assert.equal(interrupted.baseline?.sha256, sha256(baselineText))
  assert.ok(Number.isSafeInteger(interrupted.callsStarted) && interrupted.callsStarted >= 0)
  assert.ok(interrupted.rows.every(row => row.grade && caseIds.includes(row.case.id)),
    'Resume requires a recorded grade for each dispatched case arm')
}
const callsAlreadyStarted = (interrupted?.callsBeforeRetry ?? 0) + (interrupted?.callsStarted ?? 0)
assert.ok(Number.isSafeInteger(callsAlreadyStarted) && callsAlreadyStarted >= 0 && (budget === undefined || callsAlreadyStarted < budget))

const revision = '46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
const cache = join(runtime, '.state/em014-b')
const model = join(cache, 'model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots', revision)
assert.ok(existsSync(model), 'Offline model snapshot missing')
const directory = join(runtime, '.state', 'event-recall-pair-' + runId)
mkdirSync(directory)
const children = []

function launch(executable, args, options) {
  const child = spawn(executable, args, { ...options, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  children.push({ child, closed })
  return { child, closed }
}

function ready({ child, closed }, pattern, label, timeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} readiness timed out`)), timeout)
    let tail = ''
    const listen = chunk => {
      tail = (tail + chunk.toString()).slice(-12000)
      if (pattern.test(tail)) { clearTimeout(timer); resolve() }
    }
    child.stdout.on('data', listen)
    child.stderr.on('data', listen)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    closed.then(() => { clearTimeout(timer); reject(new Error(`${label} closed before readiness`)) })
  })
}

try {
  const env = { ...process.env, PYTHONPATH: [join(root, 'backend'), join(root, 'backend/.venv/Lib/site-packages'),
      join(cache, 'venv/Lib/site-packages')].join(process.platform === 'win32' ? ';' : ':'),
    HF_HUB_OFFLINE: '1', MEMORYHUB_CHROMA_PATH: '', MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH: alternateFixture ? '1' : '0',
    MEMORYHUB_EMBEDDING_MODEL: 'BAAI/bge-small-zh-v1.5', MEMORYHUB_EMBEDDING_REVISION: revision,
    MEMORYHUB_EMBEDDING_MODEL_DIR: model }
  const python = join(root, 'backend/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  await Promise.all(armNames.map(name => ready(launch(python,
    ['-X', 'utf8', join(root, 'evals/serve_asterism_event_recall_arm.py'), join(directory, name), recallSemanticSlots ? 'hybrid' : name,
      ...(snapshot ? [snapshot] : []), ...(alternateFixture ? ['--fixture', alternateFixture] : []),
      ...(recallSemanticSlots ? ['--semantic-only-slots', String(semanticSlotsByArm[name])] : [])],
    { cwd: root, env }), /ASTERISM_ARM_READY/, name, 160000)))
  const patch = join(directory, 'eval.patch.yml')
  writeFileSync(patch, JSON.stringify([
    { insert: [{ id: 'asterism-event-recall-pair-eval', name: join(runtime, 'evals/live-event-recall-pair.ts'),
      config: { directory, caseIds, requestsPerArm,
        callsAlreadyStarted, fixtureSha256: sha256(fixtureText),
        answerOnlyFinal: answerOnly, eventSourceBatch: sourceBatch, compactFinal: Boolean(values['compact-final']),
        pairedFinal, recallValue, recallStopGuidance, recallSourceBatch, recallOtherTurns, recallQueryFirst, recallCandidateTurn,
        recallCandidateAnswer, recallSourceDedup, recallReadProgress, recallNativeBaseline, recallSemanticSlots,
        requiredRoute: alternateFixture && fixture.route,
        baseline: baseline && { sha256: sha256(baselineText), route: baseline.route },
        completedReport: interrupted && resolve(interruptedPath) } }] },
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storages') } },
  ]))
  const host = launch(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: directory,
    env: { ...env, DSH_HOME: join(runtime, '.state'), DSH_AGENTS_HOME: join(runtime, '.state/agents'),
      MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(directory, 'host-isolated.db').replaceAll('\\', '/') } })
  host.child.stdout.on('data', chunk => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line.startsWith('[asterism-event-recall]')) console.log(line)
  })
  await ready(host, /dsh web: http:\/\/127\.0\.0\.1:\d+/, 'DSH', 50000)
  writeFileSync(join(directory, 'execute'), '', { flag: 'wx' })
  const reportPath = join(directory, 'report.json')
  const finished = join(directory, 'finished')
  const deadline = Date.now() + 22 * 60 * 1000
  while (Date.now() < deadline) {
    // Waiting on a separate marker avoids a Windows read lock during the writer's rename.
    if (existsSync(finished)) {
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      assert.ok(['complete', 'failed'].includes(report.state))
      writeFileSync(reportOutput, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
      console.log(JSON.stringify({ state: report.state, callsStarted: report.callsStarted, rows: report.rows.length,
        failure: report.failure, report: reportOutput }))
      if (report.state !== 'complete') process.exitCode = 1
      break
    }
    if (host.child.exitCode !== null) throw new Error('DSH exited during live run')
    await wait(400)
  }
  assert.ok(existsSync(reportOutput), 'Live deadline elapsed. A partial trace may be in the isolated run directory.')
} finally {
  for (const { child, closed } of children.reverse()) {
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null && !await Promise.race([closed.then(() => true), wait(4000, false)])) child.kill()
    await closed
  }
}
