/** Audit is best-effort and carries only identifiers. An outage cannot block agent or browser work. */
export async function recordUsage(project, observations, signal) {
  if (!observations.length || signal?.aborted) return
  try {
    const timeout = AbortSignal.timeout(800)
    const response = await fetch(new URL(project.href + '/event-usage'), {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observations }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    await response.body?.cancel()
    return response.status === 204
  } catch {
    return false
  }
}
