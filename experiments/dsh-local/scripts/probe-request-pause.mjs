import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { requestPauseProbes } from '../spikes/request-pause.mjs'
import { patchRuntime } from '../native-patches/request-pause.mjs'

const { values } = parseArgs({ options: { 'run-id': { type: 'string' } } })
const id = values['run-id'] ?? randomUUID()
if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid run ID')
const patch = patchRuntime()
if (patch.targets.some(target => target.state !== 'patched')) throw new Error('Apply the reviewed request-pause patch first')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const directory = join(fileURLToPath(new URL('../', import.meta.url)), '.state', 'request-pause-' + id)
mkdirSync(directory)
const files = ['experiments/dsh-local/spikes/request-pause.mjs', 'experiments/dsh-local/spikes/request-pause.test.mjs',
  'experiments/dsh-local/spikes/request-pause-patch.test.mjs', 'experiments/dsh-local/native-patches/request-pause-v1.json',
  'experiments/dsh-local/native-patches/request-pause.mjs', 'experiments/dsh-local/scripts/patch-request-pause.mjs',
  'experiments/dsh-local/scripts/probe-request-pause.mjs', 'evals/cases/request-pause.md']
const packages = ['dsh-agent-loop', 'dsh-agent', 'dsh-session', 'dsh-session-persistence-jsonl', 'dsh-session-projection',
  'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']
const upstream = packages.flatMap(name => ['package.json', 'lib/index.js'].map(file =>
  'experiments/dsh-local/node_modules/@deepseek-ai/' + name + '/' + file))
const hash = paths => Object.fromEntries(paths.map(path => [path,
  createHash('sha256').update(readFileSync(join(root, path))).digest('hex')]))
const results = []
for (const probe of requestPauseProbes) {
  try { results.push({ id: probe.id, name: probe.name, status: 'PASS', ...await probe.run() }) }
  catch (error) { results.push({ id: probe.id, name: probe.name, status: 'FAIL', error: error.message }); break }
}
const evidence = { case: 'native-request-pause-v1', date: '2026-11-08', syntheticEvidence: true, productionEnabled: false,
  runtime: '@deepseek-ai/dsh@0.2.2-rc.1 + memoryhub-request-pause-v1', patch,
  persistentGateImplemented: false, historyReplacementImplemented: false,
  implementationSha256: hash(files), runtimeSha256: hash(upstream), results }
writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
const markdown = ['# DSH 原生请求暂停', '',
  '本地已批准小补丁、真实原生 Agent、确定性离线流；L11 另用真实合成 JSONL。零外部模型请求，未接 MemoryHub 执行器或持久门控。', '',
  '| ID | 结果 | 观察 |', '| --- | --- | --- |',
  ...results.map(result => `| ${result.id} | ${result.status} | ${JSON.stringify(result.observations ?? { error: result.error })} |`), '',
  '显式释放最后凭据会唤醒所有待处理输入，包括 inject-only。暂停凭据只在当前进程内，插件卸载不自动释放；丢失凭据或重启仍需另行对账，不能宣称自动崩溃恢复。', ''].join('\n')
writeFileSync(join(directory, 'preview.md'), markdown, { flag: 'wx' })
console.log(JSON.stringify({ directory, probes: results.length, passed: results.filter(result => result.status === 'PASS').length }))
if (results.length !== requestPauseProbes.length || results.some(result => result.status !== 'PASS')) process.exitCode = 1
