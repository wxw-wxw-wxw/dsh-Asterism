import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { historyExitFixture } from '../evals/history-exit-fixture.mjs'
import { preflightHistoryExit, renderHistoryExit } from '../evals/history-exit.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const runtime = fileURLToPath(new URL('../', import.meta.url))
const directory = join(runtime, '.state', 'history-exit-' + id)
mkdirSync(directory) // A prior result is evidence; never overwrite it.
const statuses = {}
for (const [name, runtimeContext] of [['clean', false], ['native-context', true]]) {
  const fixture = await historyExitFixture({ runtimeContext })
  try {
    const report = preflightHistoryExit(fixture.input)
    writeFileSync(join(directory, name + '.input.json'), JSON.stringify(fixture.input, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.md'), renderHistoryExit(report), { flag: 'wx' })
    statuses[name] = { status: report.status, blockers: report.blockers }
  } finally { await fixture.dispose() }
}
console.log(JSON.stringify({ directory, synthetic_only: true, executable: false, statuses }))
if (statuses.clean.status !== 'candidate_preview' || statuses['native-context'].status !== 'blocked'
  || !statuses['native-context'].blockers.some(item => item.code === 'unknown_injection_inside_candidate')) process.exitCode = 1
