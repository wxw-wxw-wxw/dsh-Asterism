import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { archiveText, assessManualPackage, bindManualPackage, inspectPackage, manualPlan, packageCase,
  PACKAGE_SOURCE_KIND } from './manual-package-agent.mjs'
import { answers, sourceBody } from './memory-recall.mjs'
import { estimate } from './manual-package.mjs'

function runtime() {
  const archived = JSON.parse(archiveText)
  const owner = { ...archived.dataset.owner, id: randomUUID() }
  const other = randomUUID()
  const rows = structuredClone(archived.beforeSnapshot)
  for (const row of rows) {
    const project = row.event.project_id === manualPlan.project_id ? owner.id : other
    row.event.id = randomUUID()
    row.event.project_id = project
    row.terms.event_id = row.event.id
    row.terms.project_id = project
    for (const record of row.records) {
      record.id = randomUUID()
      record.event_id = row.event.id
      record.project_id = project
      record.source_header.cwd = 'D:/isolated-fixture'
    }
  }
  return { owner, rows }
}

test('binding changes only identities and reference envelope, preserving required text, selected summary and order', () => {
  const { owner, rows } = runtime()
  const binding = bindManualPackage(manualPlan, archiveText, owner, rows)
  assert.deepEqual(binding.payload.required_context, manualPlan.required)
  assert.equal(binding.payload.task_id, packageCase.expectedTaskId)
  assert.equal(binding.payload.project_id, owner.id)
  assert.equal(binding.payload.historical_events.length, 1)
  assert.deepEqual(binding.payload.historical_events[0].recorded_summary, JSON.parse(archiveText).beforeSnapshot[0].event.summary)
  assert.deepEqual(binding.payload.historical_events[0].read_refs, [{ event_id: rows[0].event.id,
    mode: 'source', session_id: 'recall-target', end_seq: 2 }])
  assert.ok(!('archive_source_refs' in binding.payload.historical_events[0]))
  assert.equal(binding.estimatedTokens, estimate(binding.text))
  assert.equal(binding.evidence.actual_package_only_tokens, null)
  assert.equal(binding.evidence.production_approved, false)
  assert.ok(answers.every(word => !binding.text.includes(word)))
  assert.equal(JSON.parse(archiveText).dataset.owner.id, manualPlan.project_id)
})

for (const kind of ['summary', 'original', 'scope', 'duplicate-session', 'missing-event']) {
  test(`rebind rejects ${kind} drift before any model request`, () => {
    const { owner, rows } = runtime()
    if (kind === 'summary') rows[0].event.summary.facts.push('UNREVIEWED')
    if (kind === 'original') rows[0].records[1].raw_event.data.content[0].text += 'UNREVIEWED'
    if (kind === 'scope') rows[3].event.project_id = owner.id
    if (kind === 'duplicate-session') rows[1].records.forEach(record => { record.dsh_session_id = 'recall-target' })
    if (kind === 'missing-event') rows.pop()
    assert.throws(() => bindManualPackage(manualPlan, archiveText, owner, rows), /binding rejected/)
  })
}

test('source pin and declared budget remain gates during rebinding', () => {
  const { owner, rows } = runtime()
  assert.throws(() => bindManualPackage(manualPlan, archiveText + '\n', owner, rows), /not valid/)
  const plan = structuredClone(manualPlan)
  plan.estimated_token_limit = 1
  assert.throws(() => bindManualPackage(plan, archiveText, owner, rows), /not valid/)
})

for (const state of ['released', 'deleted', 'summary-changed']) {
  test(`per-request verification rejects ${state} selected source`, () => {
    const { owner, rows } = runtime()
    const binding = bindManualPackage(manualPlan, archiveText, owner, rows)
    binding.assertCurrent(rows)
    if (state === 'released') rows[0].event.status = 'released'
    if (state === 'deleted') rows.shift()
    if (state === 'summary-changed') rows[0].event.summary.goal = 'Changed'
    assert.throws(() => binding.assertCurrent(rows), /selected live event changed/)
  })
}

test('inspect actual model messages detects missing, duplicated and modified package text', () => {
  const { owner, rows } = runtime()
  const binding = bindManualPackage(manualPlan, archiveText, owner, rows)
  const message = text => ({ role: 'user', content: [{ type: 'text', text }] })
  assert.equal(inspectPackage({ messages: [message(binding.text)] }, binding).packageOccurrences, 1)
  assert.equal(inspectPackage({ messages: [message(binding.text), message(binding.text)] }, binding).requiredContextCovered, false)
  assert.equal(inspectPackage({ messages: [message(binding.text.replace('current-work', 'lost-work'))] }, binding).packageOccurrences, 0)
})

function completed() {
  const { owner, rows } = runtime()
  const binding = bindManualPackage(manualPlan, archiveText, owner, rows)
  return { binding, report: { callsStarted: 2, manualPackage: binding.evidence,
    beforeSnapshotSha256: 'same', afterSnapshotSha256: 'same',
    requests: [0, 1].map(() => ({ finish: 'stop', toolNames: ['memory_read', 'memory_search'], sourceAnswersPresent: [],
      excludedMarkersPresent: [], packageOccurrences: 1, requiredContextCovered: true, selectedStateVerified: true })),
    events: [
      { type: 'user/message', data: { source: { kind: PACKAGE_SOURCE_KIND }, content: [{ type: 'text', text: binding.text }] } },
      { type: 'tool/call', data: { name: 'memory_read', callId: 'source', arguments: JSON.stringify(binding.payload.historical_events[0].read_refs[0]) } },
      { type: 'tool/result', data: { message: { toolCallId: 'source', content: [{ type: 'text', text: sourceBody() }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `${packageCase.expectedTaskId}: ${answers.join(';')}; 3; 未全量验证` }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ] } }
}

test('successful use of the supplied event need not repeat a search', () => {
  const { report } = completed()
  assert.equal(assessManualPackage(report).mechanicalPass, true)
  assert.ok(!('searched' in assessManualPackage(report).checks))
})

for (const failure of ['missing-package', 'duplicated-injection', 'wrong-task-id', 'other-event', 'unverified-state']) {
  test(`assessment exposes ${failure}`, () => {
    const { report } = completed()
    if (failure === 'missing-package') report.requests[0].packageOccurrences = 0
    if (failure === 'duplicated-injection') report.events.unshift(report.events[0])
    if (failure === 'wrong-task-id') report.events[3].data.message.content[0].text = answers.join(';') + ';3'
    if (failure === 'other-event') report.events[1].data.arguments = JSON.stringify({ mode: 'source', event_id: randomUUID() })
    if (failure === 'unverified-state') report.requests[1].selectedStateVerified = false
    assert.equal(assessManualPackage(report).mechanicalPass, false)
  })
}

test('manual-package runner preserves explicit live arming and unique-run protection', () => {
  const script = fileURLToPath(new URL('../scripts/eval-memory-recall.mjs', import.meta.url))
  const absent = spawnSync(process.execPath, [script, '--manual-package', '--live'], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(absent.status, 0)
  const id = 'guard-' + randomUUID()
  mkdirSync(fileURLToPath(new URL(`../.state/manual-package-agent-${id}`, import.meta.url)))
  const duplicate = spawnSync(process.execPath, [script, '--manual-package', '--live', '--run-id', id], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(duplicate.status, 0)
  assert.match(duplicate.stderr, /EEXIST/)
  assert.deepEqual(JSON.parse(readFileSync(new URL('./manual-package.json', import.meta.url), 'utf8')), manualPlan)
})
