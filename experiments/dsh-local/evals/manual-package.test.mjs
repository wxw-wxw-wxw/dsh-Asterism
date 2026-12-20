import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { buildManualPreview, digest, estimate, renderPreview } from './manual-package.mjs'

const plan = JSON.parse(readFileSync(new URL('./manual-package.json', import.meta.url), 'utf8'))
const sourcePath = new URL(plan.source.snapshot, new URL('./manual-package.json', import.meta.url))
const sourceText = readFileSync(sourcePath, 'utf8')
const source = JSON.parse(sourceText)
const eventId = plan.selected_events[0].event_id

function changed(mutator) {
  const proposal = structuredClone(plan), snapshot = structuredClone(source)
  mutator(proposal, snapshot)
  const text = JSON.stringify(snapshot)
  proposal.source.sha256 = digest(text)
  return { proposal, text }
}

test('manual sample keeps required items and selected summary verbatim, without original bodies or excluded markers', () => {
  const report = buildManualPreview(plan, sourceText)
  assert.equal(report.status, 'ready_for_review')
  assert.equal(report.human_approved, false)
  assert.equal(report.model_dispatched, false)
  assert.equal(report.live_state_checked, false)
  const payload = JSON.parse(report.context_text)
  assert.deepEqual(payload.required_context, plan.required)
  assert.deepEqual(payload.historical_events.map(event => event.event_id), [eventId])
  assert.deepEqual(payload.historical_events[0].recorded_summary, source.beforeSnapshot[0].event.summary)
  assert.equal(payload.historical_events[0].version_validity, 'unchecked')
  assert.deepEqual(payload.historical_events[0].archive_source_refs, [{ session_id: 'recall-target', seq_from: 0, seq_to: 2 }])
  for (const marker of [...source.caseDefinition.forbiddenMarkers, ...Object.values(source.caseDefinition.expected).filter(value => typeof value === 'string')]) {
    assert.ok(!report.context_text.includes(marker), 'Nonselected data and source-only answers cannot enter a summary preview')
  }
  assert.equal(report.budget.actual_provider_tokens, null)
  assert.ok(report.budget.proposed_estimated_tokens <= plan.estimated_token_limit)
  assert.equal(report.budget.proposed_utf8_bytes, Buffer.byteLength(report.context_text, 'utf8'))
})

test('exact estimate boundary is inclusive and one unit less blocks instead of cropping a selected event', () => {
  const baseline = buildManualPreview(plan, sourceText)
  const proposal = structuredClone(plan)
  proposal.estimated_token_limit = baseline.budget.proposed_estimated_tokens
  assert.equal(buildManualPreview(proposal, sourceText).status, 'ready_for_review')
  proposal.estimated_token_limit--
  const blocked = buildManualPreview(proposal, sourceText)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.context_text, null)
  assert.deepEqual(blocked.required_preview, plan.required)
  assert.deepEqual(blocked.blockers.map(item => item.code), ['selected_events_over_budget'])
  assert.ok(renderPreview(blocked).includes('没有生成可用上下文'))
})

test('mandatory overflow reports the problem and preserves all manually declared text', () => {
  const proposal = structuredClone(plan)
  proposal.estimated_token_limit = 1
  const report = buildManualPreview(proposal, sourceText)
  assert.ok(report.blockers.some(item => item.code === 'mandatory_over_budget'))
  assert.deepEqual(report.required_preview, plan.required)
  assert.equal(report.context_text, null)
  assert.ok(plan.required.every(item => renderPreview(report).includes(item.text)))
})

test('a required-only package is allowed, and its envelope is included in the estimate', () => {
  const proposal = structuredClone(plan)
  proposal.selected_events = []
  const report = buildManualPreview(proposal, sourceText)
  assert.equal(report.status, 'ready_for_review')
  assert.equal(report.budget.proposed_estimated_tokens, report.budget.required_only_estimated_tokens)
  assert.ok(report.budget.proposed_estimated_tokens > estimate(JSON.stringify(plan.required)))
  assert.ok(report.selection_audit.some(item => item.event_id === eventId && item.action === 'not_selected'))
})

for (const invalid of ['foreign', 'released', 'open', 'deleted', 'source-scope']) {
  test(`manual selection rejects ${invalid} instead of silently replacing it`, () => {
    const { proposal, text } = changed((p, snapshot) => {
      if (invalid === 'foreign') {
        p.selected_events = [{ event_id: snapshot.beforeSnapshot[3].event.id, reason: 'Explicit but invalid scope' }]
        p.excluded_events = []
      } else if (invalid === 'released') snapshot.beforeSnapshot[0].event.status = 'released'
      else if (invalid === 'open') snapshot.beforeSnapshot[0].event.phase = 'open'
      else if (invalid === 'deleted') snapshot.beforeSnapshot.shift()
      else snapshot.beforeSnapshot[0].records[0].project_id = 'unrelated-project'
    })
    const report = buildManualPreview(proposal, text)
    assert.equal(report.status, 'blocked')
    assert.equal(report.context_text, null)
    assert.deepEqual(report.required_preview, proposal.required)
    assert.equal(report.selection_audit[0].event_id, proposal.selected_events[0].event_id)
  })
}

test('changed snapshot and project binding fail closed, independently of semantic similarity', () => {
  assert.ok(buildManualPreview(plan, sourceText + '\n').blockers.some(item => item.code === 'snapshot_changed'))
  const proposal = structuredClone(plan)
  proposal.project_id = source.dataset.otherProjectId
  assert.ok(buildManualPreview(proposal, sourceText).blockers.some(item => item.code === 'project_binding_mismatch'))
})

test('manual order survives recency and retained-marker changes without automatic selection', () => {
  const { proposal, text } = changed((p, snapshot) => {
    snapshot.beforeSnapshot[0].event.retained = true
    snapshot.beforeSnapshot[0].event.occurred_end_at = '2030-01-01T00:00:00Z'
    p.selected_events.unshift({ event_id: snapshot.beforeSnapshot[1].event.id, reason: 'Chosen for this test only' })
    p.excluded_events.shift()
  })
  const report = buildManualPreview(proposal, text)
  assert.equal(report.status, 'ready_for_review')
  assert.deepEqual(JSON.parse(report.context_text).historical_events.map(event => event.event_id), proposal.selected_events.map(item => item.event_id))
})

test('invalid or conflicting plan fields cannot create implicit long-term state or override summaries', () => {
  for (const mutate of [p => { p.required = [] }, p => { p.estimated_token_limit = null },
    p => { p.required[1].kind = 'anchor_write' }, p => { p.selected_events[0].summary = 'overwrite' },
    p => { p.excluded_events.push(p.selected_events[0]) }, p => { p.project_id = '../other' }]) {
    const proposal = structuredClone(plan)
    mutate(proposal)
    assert.throws(() => buildManualPreview(proposal, sourceText), /Invalid manual plan/)
  }
})

test('unicode, newlines and quoted fences remain intact in the exact preview message', () => {
  const proposal = structuredClone(plan)
  proposal.required[0].text += '\n中文😀 ``` 引用边界'
  const report = buildManualPreview(proposal, sourceText)
  assert.deepEqual(JSON.parse(report.context_text).required_context, proposal.required)
  const markdown = renderPreview(report)
  assert.ok(markdown.includes('````json'))
  assert.ok(markdown.includes(report.context_text))
  assert.notEqual(report.budget.proposed_utf8_bytes, report.context_text.length)
})

test('preview generation is deterministic and leaves the archived record unchanged', () => {
  assert.deepEqual(buildManualPreview(plan, sourceText), buildManualPreview(plan, sourceText))
  assert.equal(readFileSync(sourcePath, 'utf8'), sourceText)
})

test('CLI only writes a fresh review directory and never overwrites a previous review', () => {
  const script = fileURLToPath(new URL('../scripts/preview-context-package.mjs', import.meta.url))
  const id = 'test-' + randomUUID()
  const before = digest(readFileSync(sourcePath, 'utf8'))
  const run = () => spawnSync(process.execPath, [script, '--run-id', id], { encoding: 'utf8', windowsHide: true })
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  const output = JSON.parse(first.stdout)
  assert.ok(existsSync(output.directory + '/review.json'))
  assert.ok(existsSync(output.directory + '/preview.md'))
  assert.notEqual(run().status, 0)
  assert.equal(digest(readFileSync(sourcePath, 'utf8')), before)
})
