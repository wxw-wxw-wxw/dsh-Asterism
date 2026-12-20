import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { segmentFixture } from '../evals/history-exit-segments-fixture.mjs'
import { preflightHistoryExit, renderHistoryExit } from '../evals/history-exit.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'history-exit-segments-' + id)
mkdirSync(directory)
const statuses = {}
for (const [name, crossToolPair] of [['preserved-snapshot', false], ['cross-tool-pair', true]]) {
  const fixture = await segmentFixture({ crossToolPair })
  try {
    const report = preflightHistoryExit(fixture.input)
    writeFileSync(join(directory, name + '.input.json'), JSON.stringify(fixture.input, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.md'), '来源：纯合成样例，不是用户项目。\n\n' + renderHistoryExit(report), { flag: 'wx' })
    statuses[name] = { status: report.status, fragments: report.fragment_audit.map(item => item.reason), blockers: report.blockers }
  } finally { await fixture.dispose() }
}
console.log(JSON.stringify({ directory, synthetic_only: true, executable: false, statuses }))
if (statuses['preserved-snapshot'].status !== 'candidate_preview' || statuses['cross-tool-pair'].status !== 'blocked'
  || !statuses['cross-tool-pair'].fragments.every(reason => reason === 'tool_pair_crosses_fragment_boundary')) process.exitCode = 1
