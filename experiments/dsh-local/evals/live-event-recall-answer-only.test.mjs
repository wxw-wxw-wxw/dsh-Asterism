import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { compactFinalAnswerHint, finalAnswerHint, finalAnswerPhase, originalEvidenceInInput } from './live-event-recall-pair.ts'

for (const [mode, hint] of [['original', finalAnswerHint], ['compact', compactFinalAnswerHint]]) test(`${mode} fourth native request keeps all prior tool results and disables new calls`, async t => {
  const ctx = new Context(), seen = [], executed = [], errors = []
  let armFinalAnswer
  ctx.provide('llm', { async prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const step = seen.length + 1
      seen.push({ tools: (request.tools ?? []).map(tool => tool.name).sort(),
        hint: JSON.stringify(request.messages).includes(hint),
        evidence: request.messages.filter(message => message.role === 'tool').map(message => message.content[0].text) })
      if (step === 4) {
        yield { type: 'text-delta', index: 0, text: 'Final fixture answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const block = { type: 'tool-call', id: `fixture-${step}`, name: 'memory_read', arguments: '{}' }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }
  } })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, NativeExecutor]) {
    await ctx.plugin(plugin).await()
  }
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  for (const name of ['memory_search', 'memory_read']) ctx.tools.register(defineTool({ name, description: 'Fixture tool.',
    parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => { executed.push(name); return `source-${executed.length}` } }))
  ctx.on('agent/error', ({ error }) => errors.push(error))
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'step/end' && seen.length === 3) armFinalAnswer()
  })
  const handle = await ctx.agents.create({ sessionId: SessionId(randomUUID()), agentOptions: { provider: 'fixture', model: 'fixture' },
    setup: agentCtx => {
      agentCtx.tools.restrict({ allow: ['memory_search', 'memory_read'] })
      agentCtx.systemPrompt.section({ name: 'fixture', order: 0, complete: true, text: 'Answer from source.' })
      agentCtx.systemPrompt.suppressRuntimeContext()
      armFinalAnswer = finalAnswerPhase(agentCtx, hint)
    } })
  t.after(async () => { await handle.dispose(); await ctx.fiber.dispose() })
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find the fixture.' }] }))
  await handle.agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.deepEqual(executed, ['memory_read', 'memory_read', 'memory_read'])
  assert.deepEqual(seen.map(step => step.hint), [false, false, false, true])
  assert.deepEqual(seen.slice(0, 3).map(step => step.tools), Array.from({ length: 3 }, () => ['memory_read', 'memory_search']))
  assert.deepEqual(seen[3], { hint: true, tools: [], evidence: ['source-1', 'source-2', 'source-3'] })
})

test('native recall baseline counts evidence only in the matching original tool text', () => {
  const expected = [['record', 1, 'implementation'], ['record', 4, 'verification']]
  const manifest = { events: { record: { id: 'event', library: 'library', session: 'session' } },
    libraries: { library: 'project' } }
  const source = { format: 'visible_source', session_id: 'session', event_seq: 1, text: 'final implementation' }
  const proof = { ...source, event_seq: 4, text: 'verification scope' }
  const data = { project_id: 'project', event_id: 'event', ...source }
  const message = (value, role = 'tool', isError = false) => ({
    role, isError, content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: value }) }],
  })
  const unrelated = [message({ ...data, project_id: 'foreign' }), message({ ...data, event_id: 'old' }),
    message({ ...data, event_seq: 3 }), message({ ...data, format: 'summary_json' }),
    message(data, 'assistant'), message(data, 'tool', true)]
  assert.deepEqual(originalEvidenceInInput(unrelated, expected, manifest), [])
  assert.deepEqual(originalEvidenceInInput([...unrelated, message(data)], expected, manifest), [0])
  const batch = message({ ...data, format: 'visible_sources', records: [proof, source, proof] })
  assert.deepEqual(originalEvidenceInInput([batch], expected, manifest), [0, 1])
})
