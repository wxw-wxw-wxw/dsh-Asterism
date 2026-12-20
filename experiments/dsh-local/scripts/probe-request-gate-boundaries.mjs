import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { requestGateProbes } from '../spikes/request-gate-boundaries.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'request-gate-boundaries-' + id)
mkdirSync(directory)
const files = ['experiments/dsh-local/spikes/request-gate-boundaries.mjs',
  'experiments/dsh-local/spikes/request-gate-boundaries.test.mjs',
  'experiments/dsh-local/scripts/probe-request-gate-boundaries.mjs', 'evals/cases/request-gate-boundaries.md']
const packages = ['dsh-agent-loop', 'dsh-agent', 'dsh-session', 'dsh-session-projection',
  'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']
const upstream = packages.flatMap(name => ['package.json', 'lib/index.js'].map(file =>
  'experiments/dsh-local/node_modules/@deepseek-ai/' + name + '/' + file))
const hash = paths => Object.fromEntries(paths.map(path => [path,
  createHash('sha256').update(readFileSync(join(root, path))).digest('hex')]))
const results = []
for (const probe of requestGateProbes) {
  try { results.push({ id: probe.id, name: probe.name, status: 'PASS', ...await probe.run() }) }
  catch (error) { results.push({ id: probe.id, name: probe.name, status: 'FAIL', error: error.message }); break }
}
const evidence = { case: 'native-request-gate-boundaries-v1', date: '2026-11-08',
  runtime: '@deepseek-ai/dsh@0.2.2-rc.1', syntheticEvidence: true, productionEnabled: false,
  requestGateImplemented: false, implementationSha256: hash(files), upstreamSha256: hash(upstream), results }
writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
const markdown = ['# DSH 请求门控边界', '',
  '真实原生 Agent 和内存合成会话；模型服务为确定性本地流替身，无供应商、网络或模型费用。不是生产请求门控。', '',
  '| ID | 结果 | 观察 |', '| --- | --- | --- |',
  ...results.map(result => `| ${result.id} | ${result.status} | ${JSON.stringify(result.observations ?? { error: result.error })} |`), '',
  'PASS 表示边界观察符合预期，不表示这些插件技巧已满足无损暂停。拒绝/取消可能消耗已 claim 输入；仅等待缺少取消/卸载/恢复协议；状态取消缺少公开的无新输入唤醒能力。', ''].join('\n')
writeFileSync(join(directory, 'preview.md'), markdown, { flag: 'wx' })
console.log(JSON.stringify({ directory, probes: results.length, passed: results.filter(result => result.status === 'PASS').length }))
if (results.length !== requestGateProbes.length || results.some(result => result.status !== 'PASS')) process.exitCode = 1
