import { spawn } from 'node:child_process'

// The updater logs long after the terminal closes. Give Electron its own NUL
// handles instead of pipes owned by this launcher. Host logs may contain tokens.
const [, , executable, ...args] = process.argv
const desktop = spawn(executable, args, { detached: true, stdio: 'ignore' })
const startup = setTimeout(() => {
  desktop.unref()
  console.log(`Desktop started (PID ${desktop.pid}).`)
}, 3500)

desktop.once('error', error => {
  clearTimeout(startup)
  console.error('Could not start Desktop:', error.message)
  process.exitCode = 1
})
desktop.once('exit', code => {
  clearTimeout(startup)
  // Only the Windows parent can verify that Electron handed off to a live window.
  if (code === 0 && args.some(arg => arg.startsWith('--user-data-dir='))) {
    process.exitCode = 10
    return
  }
  console.error(`Desktop exited early (code ${code}). Fully quit Harness from the tray before retrying.`)
  process.exitCode = 1
})
