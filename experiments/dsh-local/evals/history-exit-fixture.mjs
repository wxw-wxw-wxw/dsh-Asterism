import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore } from '@deepseek-ai/dsh-session'
import Query from '@deepseek-ai/dsh-session-query-sqlite'

export const summary = { goal: 'Synthetic debug history', facts: ['Source preserved'], decisions: [], suggestions: [],
  hypotheses: ['Unverified cause'], outcome: 'incomplete', outcome_detail: 'Topic ended; task not proven complete', next_steps: [] }

/** Actual DSH event envelopes, synthetic content and API-shaped archive evidence; no live service. */
export async function historyExitFixture({ runtimeContext = false, runtimeMessages, firstQuestionText, secondQuestionText, eventCount = 3,
  projectId = '11111111-1111-4111-8111-111111111111',
  rootPath = fileURLToPath(new URL('../test-workspace/', import.meta.url)) } = {}) {
  const ctx = new Context()
  try {
    ctx.plugin(SessionStore)
    await ctx.plugin(Query, { path: ':memory:', openAt: 'never' }).await()
    const session = ctx.sessions.create('history-exit-fixture', { meta: { cwd: rootPath } })
    const ids = Array.from({ length: eventCount }, (_, index) => `22222222-2222-4222-8222-${String(index + 1).padStart(12, '0')}`)
    let system, task
    for (let turn = 1; turn <= eventCount; turn++) {
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step: 1 })
      if (turn === 1) system = session.append('system/message', { turn, step: 1,
        message: createSystemMessage('PROJECT_CONSTRAINT: keep Python and SQLite') }, { surfaceOp: 'append' })
      const question = session.append('user/message', createUserMessage({ source: { kind: 'user' },
        content: [{ type: 'text', text: turn === eventCount ? 'CURRENT_TASK: continue current work'
          : turn === 1 && firstQuestionText !== undefined ? firstQuestionText
            : turn === 2 && secondQuestionText !== undefined ? secondQuestionText : `EVENT_${turn}: investigate` }] }), { surfaceOp: 'append' })
      if (turn === eventCount) task = question
      const injections = runtimeMessages ?? (runtimeContext ? [{ source: { kind: 'runtime-context' },
        text: 'SYNTHETIC_NATIVE_PRIVATE: unclassified project context' }] : [])
      const appendInjections = position => {
        if (turn !== 1) return
        for (const message of injections) if ((message.position ?? 'before-tools') === position) {
          session.append('user/message', createUserMessage({ source: message.source,
            content: [{ type: 'text', text: message.text }] }), { surfaceOp: 'append' })
        }
      }
      appendInjections('before-tools')
      if (turn === 1) {
        session.append('assistant/message', { turn, step: 1, stream: [],
          message: createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [
            { type: 'tool-call', id: 'synthetic-call', name: 'inspect_cache', arguments: '{}' }] }) }, { surfaceOp: 'append' })
        session.append('tool/call', { turn, step: 1, callId: 'synthetic-call', name: 'inspect_cache', arguments: '{}' })
        appendInjections('between-tool-call-and-result')
        session.append('tool/result', { turn, step: 1, message: createToolResultMessage({ callId: 'synthetic-call',
          content: [{ type: 'text', text: 'OLD_DEBUG_DETAIL: tenant scope evidence\n'.repeat(120) }], isError: false }) }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step: 1 })
        session.append('step/start', { turn, step: 2 })
      }
      const step = turn === 1 ? 2 : 1
      session.append('assistant/message', { turn, step, stream: [], message: createAssistantMessage({
        source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: `Event ${turn} reply` }] }) }, { surfaceOp: 'append' })
      session.append('step/end', { turn, step })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const snapshot = await ctx.sessionQuery.readSession(session.id)
    const turns = []
    let selected
    for (const event of snapshot.events) {
      if (event.type === 'turn/start') { selected = []; turns.push(selected) }
      if (selected) selected.push(event)
      if (event.type === 'turn/end') selected = null
    }
    const events = ids.map((id, index) => ({ id, project_id: projectId, title: `Synthetic event ${index + 1}`,
      event_type: 'debug', phase: index === eventCount - 1 ? 'open' : 'sealed', status: 'active',
      summary: index === eventCount - 1 ? null : structuredClone(summary), updated_at: '2026-11-08T00:00:00Z' }))
    const receipts = turns.map((turn, index) => ({ project_id: projectId, session_id: session.id,
      start_seq: turn[0].seq, end_seq: turn.at(-1).seq, status: 'accepted', event_id: ids[index],
      sealed_event_id: index > 0 ? ids[index - 1] : null }))
    const records = turns.flatMap((turn, index) => turn.map(raw => ({ project_id: projectId, event_id: ids[index],
      dsh_session_id: session.id, event_seq: raw.seq, source_header: structuredClone(snapshot.session), raw_event: structuredClone(raw) })))
    const input = { schema_version: 1, scope: { project_id: projectId, session_id: session.id,
      root_path: rootPath, current_cwd: rootPath }, snapshot,
      observation: { through_seq: snapshot.events.length - 1, surface_nodes: [...session.surface.nodes],
        content_generation: session.surface.contentGeneration, activity: 'idle' },
      archive: { project: { id: projectId, root_path: rootPath }, events, receipts, records,
        stream: { project_id: projectId, session_id: session.id, last_end_seq: receipts.at(-1).end_seq, current_event: events.at(-1) } },
      trigger: { kind: 'event_sealed', project_id: projectId, session_id: session.id, event_id: ids.at(-2) },
      required: [{ id: 'constraint', kind: 'project_constraint', seq: system.seq, text: 'PROJECT_CONSTRAINT: keep Python and SQLite' },
        { id: 'task', kind: 'current_task', seq: task.seq, text: 'CURRENT_TASK: continue current work' }], estimated_token_limit: 1800 }
    return { ctx, session, turns, input, dispose: () => ctx.fiber.dispose() }
  } catch (error) { await ctx.fiber.dispose(); throw error }
}
