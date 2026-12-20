import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { projectUrl } from '../../turn-capture/src/index.ts'
import { canonicalWorkspace, closedTurns } from '../../turn-capture/src/collector.ts'
import { identity } from '../../../evals/history-exit.mjs'

const size = value => Buffer.byteLength(JSON.stringify(value))
export function fail(code) { throw Object.assign(new Error('History preview stopped'), { previewCode: code }) }
const same = (a, b) => identity(a) === identity(b)

/** Explicit human input only. This file never becomes formal Anchor/Active Task state. */
export async function readPlan(path, projectId, sessionId) {
  const file = await open(path, 'r')
  let text
  try {
    if ((await file.stat()).size > 65536) fail('plan_too_large')
    text = await file.readFile('utf8')
    if (Buffer.byteLength(text) > 65536) fail('plan_too_large')
  } finally { await file.close() }
  const value = JSON.parse(text)
  if (value?.version !== 1 || value.project_id !== projectId || !Array.isArray(value.sessions)
    || value.sessions.length > 64 || new Set(value.sessions.map(item => item?.session_id)).size !== value.sessions.length) fail('plan_scope_or_shape')
  const plan = value.sessions.find(item => item?.session_id === sessionId)
  if (!plan || !Array.isArray(plan.required) || plan.required.length < 2 || plan.required.length > 64
    || !Number.isSafeInteger(plan.estimated_token_limit) || plan.estimated_token_limit < 1) fail('plan_required_missing')
  return { plan, hash: createHash('sha256').update(text).digest('hex') }
}

/** GET-only, no redirects or backend error bodies; bound both each body and the whole collection. */
export function backendReader(signal, maxResponseBytes = 1048576) {
  let total = 0
  return async url => {
    signal.throwIfAborted()
    const response = await fetch(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal })
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json') || !response.body) {
      await response.body?.cancel(); fail('archive_unavailable')
    }
    const reader = response.body.getReader(), chunks = []
    let bytes = 0
    try {
      while (true) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        total += part.value.byteLength
        if (bytes > maxResponseBytes || total > 4194304) fail('source_size_limit')
        chunks.push(part.value)
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  }
}

export function observe(agent) {
  return { through_seq: agent.session.seq - 1, surface_nodes: [...agent.session.surface.nodes],
    content_generation: agent.session.surface.contentGeneration, activity: agent.status }
}

/** Called inside a native maintenance task. It supplies current snapshots, never frozen-history claims. */
export async function collectInput(ctx, config, agent, notice, signal) {
  const target = projectUrl(config.backendUrl, config.projectId), get = backendReader(signal)
  const originalPlan = await readPlan(config.planFile, config.projectId, agent.id)
  signal.throwIfAborted()
  const project = await get(target)
  const scopeValid = () => project.id === config.projectId && project.capture_enabled === true
    && agent.session.header.origin !== 'subagent'
    && canonicalWorkspace(project.root_path) === canonicalWorkspace(agent.session.header.cwd)
    && canonicalWorkspace(project.root_path) === canonicalWorkspace(ctx.workingDirectory.get(agent.session))
  if (!scopeValid()) fail('scope_or_recording_changed')
  const snapshot = await ctx.sessionQuery.readSession(SessionId(agent.id)), observation = observe(agent)
  if (snapshot.inheritedEventCount !== 0 || size(snapshot) > 1048576) fail('source_size_or_inheritance')
  const turns = closedTurns(snapshot, -1, config.projectId)
  if (!turns.length || turns.length > 64) fail('turn_count_limit')
  const streamTarget = new URL(`${target}/streams/${encodeURIComponent(agent.id)}`)
  const stream = await get(streamTarget), receipts = [], events = [], records = []
  for (const turn of turns) receipts.push(await get(new URL(`${streamTarget}/turns/${turn.endSeq}`)))
  if (receipts.some(item => item.status !== 'accepted' || typeof item.event_id !== 'string')) fail('receipt_not_active')
  for (const id of new Set(receipts.map(item => item.event_id))) {
    const eventTarget = new URL(`${target}/events/${encodeURIComponent(id)}`)
    events.push(await get(eventTarget))
    for (let offset = 0; ; offset += 100) {
      const page = await get(new URL(`${eventTarget}/records?limit=100&offset=${offset}`))
      if (!Array.isArray(page) || page.length > 100 || records.length + page.length > 4096) fail('record_count_limit')
      records.push(...page)
      if (page.length < 100) break
    }
  }
  const sealed = events.filter(item => item.phase === 'sealed').sort((a, b) =>
    Math.min(...receipts.filter(item => item.event_id === a.id).map(item => item.start_seq))
    - Math.min(...receipts.filter(item => item.event_id === b.id).map(item => item.start_seq)))
  if (!sealed.some(event => event.id === notice.eventId && event.status === 'active')) fail('not_confirmed_sealed')
  const input = { schema_version: 1, selection_mode: 'preserve_injections',
    scope: { project_id: config.projectId, session_id: agent.id, root_path: project.root_path,
      current_cwd: ctx.workingDirectory.get(agent.session) }, snapshot, observation,
    archive: { project, stream, receipts, events, records },
    trigger: { kind: 'event_sealed', project_id: config.projectId, session_id: agent.id, event_id: sealed.at(-1).id },
    required: originalPlan.plan.required, estimated_token_limit: originalPlan.plan.estimated_token_limit }
  if (size(input) > 1048576) fail('source_size_limit')
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (!same(observation, observe(agent)) || !scopeValid()) fail('source_changed_during_read')
  }
  return { input, assertCurrent, validate: async () => {
    assertCurrent()
    if (!same(project, await get(target)) || !same(stream, await get(streamTarget))) fail('archive_changed_during_read')
    for (const event of events) {
      if (!same(event, await get(new URL(`${target}/events/${encodeURIComponent(event.id)}`)))) fail('archive_changed_during_read')
    }
    if ((await readPlan(config.planFile, config.projectId, agent.id)).hash !== originalPlan.hash) fail('plan_changed_during_read')
    assertCurrent()
  } }
}
