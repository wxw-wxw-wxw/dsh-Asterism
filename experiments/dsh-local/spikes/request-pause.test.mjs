import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { patchRuntime } from '../native-patches/request-pause.mjs'
import { requestPauseProbes } from './request-pause.mjs'

const states = new Set(patchRuntime().targets.map(target => target.state))
assert.equal(states.size, 1, 'Finish applying or reverting the request-pause patch before testing')
const skip = states.has('original') ? 'Requires the optional native request-pause patch' : false

for (const probe of requestPauseProbes) test(probe.id + ' ' + probe.name, { timeout: 15000, skip }, probe.run)

test('pause probe CLI records offline observations and refuses overwrite', { skip }, () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const args = ['scripts/probe-request-pause.mjs', '--run-id', 'test-' + randomUUID()]
  const first = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000 })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'evidence.json'), 'utf8'), evidence = JSON.parse(before)
  assert.equal(evidence.results.length, 12)
  assert.ok(evidence.results.every(result => result.status === 'PASS' && result.actual_model_requests === 0 && result.history_replacements === 0))
  const second = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'evidence.json'), 'utf8'), before)
})
