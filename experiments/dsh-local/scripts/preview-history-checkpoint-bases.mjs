import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { planningBasisFixture } from '../evals/history-checkpoint-bases-fixture.mjs'
import { preflightHistoryExit, renderHistoryExit } from '../evals/history-exit.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'history-checkpoint-bases-' + id)
mkdirSync(directory)
const fixture = await planningBasisFixture(), statuses = {}
try {
  const current = structuredClone(fixture.advanced)
  Object.assign(current.archive.events[0], { event_type: 'work', tags: ['user-reviewed'], retained: true,
    updated_at: '2026-11-08T08:00:00Z' })
  const released = structuredClone(current)
  released.archive.events[0].status = 'released'
  for (const [name, input, planningBases] of [['new-round', current, fixture.planningBases],
    ['released-event', released, fixture.planningBases], ['missing-basis', current, {}]]) {
    const report = preflightHistoryExit(input, { planningBases })
    writeFileSync(join(directory, name + '.input.json'), JSON.stringify({ input, planningBases }, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(directory, name + '.md'), '来源：纯合成规划/当前快照，不是用户会话或真实执行。\n\n' + renderHistoryExit(report), { flag: 'wx' })
    statuses[name] = { status: report.status, review: report.checkpoint_review, blockers: report.blockers }
  }
} finally { await fixture.dispose() }
console.log(JSON.stringify({ directory, synthetic_only: true, executable: false, statuses }))
if (statuses['new-round'].status !== 'candidate_preview' || statuses['released-event'].status !== 'blocked'
  || statuses['released-event'].review.historical !== 'verified_snapshot_only' || statuses['missing-basis'].status !== 'blocked') process.exitCode = 1
