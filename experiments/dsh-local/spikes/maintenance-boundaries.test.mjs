import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { maintenanceProbes } from './maintenance-boundaries.mjs'

for (const probe of maintenanceProbes) test(probe.id + ' ' + probe.name, { timeout: 10000 }, probe.run)

test('maintenance probe CLI records outcomes and refuses to overwrite an earlier run', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const args = ['scripts/probe-maintenance-boundaries.mjs', '--run-id', 'test-' + randomUUID()]
  const first = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(first.status, 0, first.stderr + first.stdout)
  const directory = JSON.parse(first.stdout).directory
  const before = readFileSync(join(directory, 'evidence.json'), 'utf8'), evidence = JSON.parse(before)
  assert.equal(evidence.results.length, 14)
  assert.ok(evidence.results.every(result => result.status === 'PASS' && result.model_entries === 0 && result.history_replacements === 0))
  const second = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.notEqual(second.status, 0)
  assert.equal(readFileSync(join(directory, 'evidence.json'), 'utf8'), before)
})
