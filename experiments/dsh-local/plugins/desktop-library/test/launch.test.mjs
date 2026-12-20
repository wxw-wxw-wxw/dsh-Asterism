import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../launch.mjs', import.meta.url))
const executable = process.env.ASTERISM_TEST_DESKTOP_EXE || process.execPath
function launch(cwd, code) {
  return spawnSync(process.execPath, [launcher, executable, '-e', code], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
}

test('desktop can log after the launcher and its output pipes are gone', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'asterism desktop '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // A synchronous launch also waits for EOF on captured streams. Inheriting
  // either pipe would prevent the test from releasing the child in time.
  const result = launch(cwd, `
    const fs = require('node:fs')
    const deadline = setTimeout(() => process.exit(2), 8000)
    const timer = setInterval(() => {
      if (!fs.existsSync('released')) return
      clearInterval(timer)
      clearTimeout(deadline)
      console.info('Checking for update')
      console.error('Diagnostic')
      setTimeout(() => fs.writeFileSync('finished', 'ok'), 100)
    }, 25)
  `)
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.match(result.stdout, /Desktop started \(PID \d+\)/)
  writeFileSync(join(cwd, 'released'), '')
  for (let attempt = 0; attempt < 60; attempt++) {
    await delay(50)
    try {
      if (readFileSync(join(cwd, 'finished'), 'utf8') === 'ok') return
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  assert.fail('No completion after the late console writes')
})

test('clean exit requires a profile and a parent window check, never unconditional success', () => {
  assert.equal(launch(tmpdir(), 'process.exit(0)').status, 1)
  const result = spawnSync(process.execPath, [launcher, executable, '-e', 'process.exit(0)', '--', '--user-data-dir=sample'], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  assert.equal(result.status, 10, result.stderr)
  assert.doesNotMatch(result.stdout, /Desktop started/)
})

test('desktop exiting early still fails the launch', () => {
  const result = launch(tmpdir(), 'process.exit(7)')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /exited early \(code 7\)/)
  assert.doesNotMatch(result.stdout, /Desktop started/)
})

test('shortcut reaches the desktop checks without pwsh on PATH', { skip: process.platform !== 'win32' }, t => {
  // Omit the app on purpose so the test cannot open a GUI or touch a real profile.
  const cwd = mkdtempSync(join(import.meta.dirname, 'asterism shortcut '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const local = join(cwd, 'experiments', 'dsh-local')
  mkdirSync(local, { recursive: true })
  copyFileSync(new URL('../../../../../Asterism.cmd', import.meta.url), join(cwd, 'Asterism.cmd'))
  copyFileSync(new URL('../../../start-desktop.ps1', import.meta.url), join(local, 'start-desktop.ps1'))
  const system = join(process.env.SystemRoot, 'System32')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'))
  env.Path = system
  const result = spawnSync(join(system, 'cmd.exe'), ['/d', '/c', 'Asterism.cmd', '-PrepareOnly'],
    { cwd, env, encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 1, result.error?.message)
  assert.match(result.stderr, /DeepSeek Harness Desktop 0\.3\.0-rc\.1 was not found/)
})
