import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkpointFixture, applySyntheticCheckpoint } from '../evals/history-checkpoints-fixture.mjs'
import { preflightHistoryExit, renderHistoryExit } from '../evals/history-exit.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'history-checkpoints-' + id)
mkdirSync(directory)
const fixture = await checkpointFixture()
const statuses = {}
try {
  const first = applySyntheticCheckpoint(fixture.input)
  const second = applySyntheticCheckpoint(first.input)
  const tampered = structuredClone(first.input)
  tampered.snapshot.events[first.event.seq].data.content[0].text += ' TAMPERED'
  for (const [name, input] of [['next-fragment', first.input], ['finished-originals', second.input], ['tampered-checkpoint', tampered]]) {
    const report = preflightHistoryExit(input)
    writeFileSync(join(directory, name + '.input.json'), JSON.stringify(input, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.md'), '来源：脱离宿主的纯合成回放；不是用户会话或真实执行。\n\n' + renderHistoryExit(report), { flag: 'wx' })
    statuses[name] = { status: report.status, checkpoints: report.checkpoint_audit.length, blockers: report.blockers }
  }
} finally { await fixture.dispose() }
console.log(JSON.stringify({ directory, synthetic_only: true, production_execution: false, statuses }))
if (statuses['next-fragment'].status !== 'candidate_preview' || statuses['finished-originals'].status !== 'no_candidates'
  || statuses['tampered-checkpoint'].status !== 'blocked') process.exitCode = 1
