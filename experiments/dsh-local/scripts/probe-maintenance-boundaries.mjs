import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { maintenanceProbes } from '../spikes/maintenance-boundaries.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'maintenance-boundaries-' + id)
mkdirSync(directory)
const files = ['experiments/dsh-local/spikes/maintenance-boundaries.mjs',
  'experiments/dsh-local/spikes/maintenance-boundaries.test.mjs',
  'experiments/dsh-local/scripts/probe-maintenance-boundaries.mjs', 'evals/cases/maintenance-boundaries.md']
const packages = ['dsh-agent-loop', 'dsh-agent', 'dsh-session', 'dsh-session-projection',
  'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']
const upstream = packages.flatMap(name => ['package.json', 'lib/index.js'].map(file =>
  'experiments/dsh-local/node_modules/@deepseek-ai/' + name + '/' + file))
const hash = paths => Object.fromEntries(paths.map(path => [path,
  createHash('sha256').update(readFileSync(join(root, path))).digest('hex')]))
const results = []
for (const probe of maintenanceProbes) {
  try { results.push({ id: probe.id, name: probe.name, status: 'PASS', ...await probe.run() }) }
  catch (error) { results.push({ id: probe.id, name: probe.name, status: 'FAIL', error: error.message }); break }
}
const evidence = { case: 'native-maintenance-boundaries-v1', date: '2026-11-08',
  runtime: '@deepseek-ai/dsh@0.2.2-rc.1', syntheticEvidence: true, productionEnabled: false,
  historyReplacementImplemented: false, implementationSha256: hash(files), upstreamSha256: hash(upstream), results }
writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
const markdown = ['# DSH 原生维护边界探针', '',
  '真实原生 Agent 调度器、内存合成会话。轮次在 pre-step 拒绝，未发送模型、未执行历史替换，不是生产监听器或完整 Host 验收。', '',
  '| ID | 结果 | 观察 |', '| --- | --- | --- |',
  ...results.map(result => `| ${result.id} | ${result.status} | ${JSON.stringify(result.observations ?? { error: result.error })} |`), '',
  '原生 runMaintenance 仅互斥同一 Agent driver；不等于全局日志锁、存活证明、跨服务事务或持久化保证。whenIdle 不预留空闲，取消需要任务配合。', ''].join('\n')
writeFileSync(join(directory, 'preview.md'), markdown, { flag: 'wx' })
console.log(JSON.stringify({ directory, probes: results.length, passed: results.filter(result => result.status === 'PASS').length }))
if (results.length !== maintenanceProbes.length || results.some(result => result.status !== 'PASS')) process.exitCode = 1
