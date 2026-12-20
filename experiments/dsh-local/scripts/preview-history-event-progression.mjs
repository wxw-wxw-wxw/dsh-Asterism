import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { eventProgressionFixture, applyProgressionCheckpoint } from '../evals/history-event-progression-fixture.mjs'
import { preflightHistoryExit, renderHistoryExit } from '../evals/history-exit.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'history-event-progression-' + id)
mkdirSync(directory)
const fixture = await eventProgressionFixture({ eventCount: 5 }), statuses = {}
let residual
try {
  const first = applyProgressionCheckpoint(fixture.input)
  const next = applyProgressionCheckpoint(first.input, first.planningBases)
  const third = applyProgressionCheckpoint(next.input, next.planningBases)
  const complete = applyProgressionCheckpoint(third.input, third.planningBases)
  residual = await eventProgressionFixture({ longPrefix: false })
  const short = applyProgressionCheckpoint(residual.input)
  for (const [name, state] of [['next-event', next], ['all-covered', complete], ['short-residual', short]]) {
    const { input, planningBases } = state
    const report = preflightHistoryExit(input, { planningBases })
    writeFileSync(join(directory, name + '.input.json'), JSON.stringify({ input, planningBases }, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.md'), '来源：脱离宿主的纯合成数据，不是用户会话或真实执行。\n\n' + renderHistoryExit(report), { flag: 'wx' })
    statuses[name] = { status: report.status, progression: report.progression, blockers: report.blockers }
  }
} finally { await residual?.dispose(); await fixture.dispose() }
console.log(JSON.stringify({ directory, synthetic_only: true, executable: false, statuses }))
if (statuses['next-event'].status !== 'candidate_preview' || statuses['next-event'].progression.completed_event_ids.length !== 1
  || statuses['all-covered'].status !== 'no_candidates' || statuses['all-covered'].progression.completed_event_ids.length !== 3
  || statuses['short-residual'].status !== 'blocked' || statuses['short-residual'].progression.examined_event_ids.length !== 1) process.exitCode = 1
