import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

type Failure = 'starting' | 'runtime-unavailable' | 'startup-failed' | 'startup-timeout' | 'stopped'
type BackendState = { url: URL } | { reason: Failure }

const backendRoot = fileURLToPath(new URL('../../../../../backend/', import.meta.url))
const defaultPython = join(backendRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

/** Own one loopback worker. The open pipe ties its lifetime to this Host, including on Windows. */
export function startManagedBackend(python = defaultPython, startupTimeoutMs = 60000) {
  let worker = startWorker(python, startupTimeoutMs)
  let stopping = false
  let retrying: Promise<void> | undefined
  return {
    current: (): BackendState => retrying ? { reason: 'starting' } : worker.current(),
    retry() {
      const state = worker.current()
      if (stopping || retrying || 'url' in state || state.reason === 'starting') return
      // Wait for the previous writer to close, including a timed-out startup.
      retrying = worker.stop().then(() => {
        if (!stopping) worker = startWorker(python, startupTimeoutMs)
      }).finally(() => { retrying = undefined })
    },
    stop() {
      stopping = true
      return worker.stop()
    },
  }
}

function startWorker(python: string, startupTimeoutMs: number) {
  const child = spawn(python, ['-m', 'app.managed_server'], { cwd: backendRoot, windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env,
      ...(process.env.MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH !== '1' && process.env.MEMORYHUB_EVENT_VECTOR_SEARCH !== '1'
        && { MEMORYHUB_CHROMA_PATH: '' }) } })
  let state: BackendState = { reason: 'starting' }
  let ending: Promise<void> | undefined
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  child.stdin.on('error', () => { /* A failed child may close stdin before its exit event. */ })

  function shutdown() {
    if (ending) return ending
    child.stdin.end()
    // The Python launcher can outlive the HTTP socket while the app drains requests.
    const force = setTimeout(() => child.kill(), 5500)
    force.unref()
    return ending = closed.finally(() => clearTimeout(force))
  }

  const deadline = setTimeout(() => {
    state = { reason: 'startup-timeout' }
    void shutdown()
  }, startupTimeoutMs)
  deadline.unref()
  const output = createInterface({ input: child.stdout })
  output.on('line', line => {
    const match = /^MEMORYHUB_READY ([0-9]{1,5})$/.exec(line)
    if (!match || !('reason' in state) || state.reason !== 'starting') return
    const port = Number(match[1])
    if (port < 1 || port > 65535) return
    clearTimeout(deadline)
    state = { url: new URL(`http://127.0.0.1:${port}`) }
  })
  child.once('error', () => {
    clearTimeout(deadline)
    state = { reason: 'runtime-unavailable' }
  })
  void closed.then(() => {
    clearTimeout(deadline)
    output.close()
    if ('url' in state) state = { reason: 'stopped' }
    else if (state.reason === 'starting') state = { reason: 'startup-failed' }
  })

  return { current: () => state, stop() {
    clearTimeout(deadline)
    state = { reason: 'stopped' }
    return shutdown()
  } }
}
