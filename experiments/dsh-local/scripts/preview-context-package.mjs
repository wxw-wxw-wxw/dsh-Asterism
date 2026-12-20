import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildManualPreview, digest, renderPreview } from '../evals/manual-package.mjs'

const { values } = parseArgs({ options: { plan: { type: 'string', default: 'evals/manual-package.json' },
  'run-id': { type: 'string' } } })
const runtime = fileURLToPath(new URL('../', import.meta.url))
const read = path => {
  if (statSync(path).size > 1048576) throw new Error('Manual preview input exceeds 1 MiB')
  return readFileSync(path, 'utf8')
}
const planPath = resolve(runtime, values.plan)
const planText = read(planPath), plan = JSON.parse(planText)
if (typeof plan.source?.snapshot !== 'string') throw new Error('Plan requires a source snapshot')
const sourceText = read(resolve(dirname(planPath), plan.source.snapshot))
const review = { ...buildManualPreview(plan, sourceText), plan_sha256: digest(planText) }
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const directory = join(runtime, '.state', 'manual-package-' + id)
mkdirSync(directory)
writeFileSync(join(directory, 'review.json'), JSON.stringify(review, null, 2) + '\n', { flag: 'wx' })
writeFileSync(join(directory, 'preview.md'), renderPreview(review), { flag: 'wx' })
console.log(JSON.stringify({ directory, status: review.status, budget: review.budget, blockers: review.blockers }))
if (review.status !== 'ready_for_review') process.exitCode = 1
