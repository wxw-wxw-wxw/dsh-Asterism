import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import { PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc'
import { knowledgePromptPrefix, knowledgeReferenceLabel, knowledgeReferenceSelection, promptLibraryPrefix } from '../../prompt-library-id.mjs'
import { trackPromptScopes } from '../src/prompt-scope.ts'

test('DSH claims prompt identity before tool selection and can coalesce steers in one step', { timeout: 10000 }, async t => {
  const ctx = new Context(), log = [], errors = [], requests = [], scopes = []
  const first = Promise.withResolvers(), unblock = Promise.withResolvers()
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      requests.push(request.messages.filter(message => message.source?.rpcId).map(message => message.source.rpcId))
      if (requests.length === 1) { first.resolve(); await unblock.promise }
      yield { type: 'text-delta', index: 0, text: 'offline fixture' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) {
    await ctx.plugin(plugin).await()
  }
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  const scopeOf = trackPromptScopes(ctx)
  ctx.on('agent/error', ({ error }) => { errors.push(error); first.reject(error) })
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (message.source.rpcId) log.push(['claimed', agent.id, turn, message.source.rpcId])
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => log.push(['discarded', agent.id, message.source.rpcId]))
  ctx.on('agent/pre-step', ({ agent, messages, turn, step }, next) => {
    log.push(['pre-step', agent.id, turn, step, ...messages.flatMap(message => message.source.rpcId ?? [])])
    return next()
  })
  ctx.tools.register(defineTool({ name: 'memoryhub_probe', description: 'Offline routing boundary probe.',
    parameters: {}, output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'unused' }] },
    execute: () => 'unused' }), {
    when: ({ agent }) => { log.push(['resolve-tools', agent.id]); scopes.push(scopeOf(agent)); return true },
  })
  const handle = await ctx.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd: process.cwd() },
    agentOptions: { provider: 'offline', model: 'fixture' } })
  t.after(async () => { unblock.resolve(); await handle.dispose(); await ctx.fiber.dispose() })
  const { agent } = handle
  const message = (label, index) => {
    const id = randomUUID()
    const rpcId = index === 0 || index === 2 || index === 3
      ? promptLibraryPrefix + id.slice(promptLibraryPrefix.length) : id
    return createUserMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: label }] })
  }
  const messages = ['start', 'next', 'canceled', 'steer 1', 'steer 2'].map(message)
  const [start, next, canceled, firstSteer, secondSteer] = messages
  const [a, b, c, d, e] = messages.map(item => item.source.rpcId)
  agent.followup(start)
  await first.promise
  agent.followup(next)
  agent.followup(canceled)
  assert.equal(agent.inbox.remove(canceled.id), true)
  agent.steer(firstSteer)
  agent.steer(secondSteer)
  unblock.resolve()
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  const relevant = log.filter(row => row[0] !== 'pre-step' || row.length > 4).map(([kind, id, ...value]) => {
    assert.equal(id, agent.id)
    return [kind, ...value]
  })
  assert.deepEqual(relevant, [
    ['claimed', 1, a], ['resolve-tools'], ['pre-step', 1, 1, a], ['discarded', c],
    ['claimed', 1, d], ['claimed', 1, e], ['resolve-tools'], ['pre-step', 1, 2, d, e],
    ['claimed', 2, b], ['resolve-tools'], ['pre-step', 2, 1, b],
  ])
  assert.deepEqual(requests, [[a], [a, d, e], [a, d, e, b]])
  assert.deepEqual(scopes, [a, null, undefined], 'Mixed steering closes recall; the next ordinary turn uses its default.')
  assert.equal(scopeOf(agent), undefined)
  assert.deepEqual(agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.rpcId)
    .map(event => event.data.source.rpcId), [a, d, e, b])
})

test('claim-time restriction and scoped presentation have different boundaries for agent-local tools', { timeout: 10000 }, async t => {
  const ctx = new Context(), requests = [], errors = [], handles = [], executed = [], guardDenials = []
  const earlyCalls = [], historicalToolResults = []
  const opened = Promise.withResolvers(), resume = Promise.withResolvers()
  const cancelOpened = Promise.withResolvers(), cancelResume = Promise.withResolvers()
  ctx.provide('llm', { prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      const last = request.messages.findLast(message => message.source?.kind === 'user')
      const label = last.content[0].text
      requests.push([label, (request.tools ?? []).map(tool => tool.name).sort()])
      if (label === 'wrapped') historicalToolResults.push(request.messages.some(message => message.toolCallId === 'after reference-local'))
      if (label === 'selected') { opened.resolve(); await resume.promise }
      if (label === 'cancel scope') { cancelOpened.resolve(); await cancelResume.promise }
      if (['reference', 'after reference', 'wrapped', 'early', 'later prepend', 'pipeline gate'].includes(label)
        && !request.messages.some(message => message.toolCallId === label + '-local')) {
        const targets = ['session_local_probe']
        if (label === 'reference' || label === 'pipeline gate') targets.push('workspace_probe')
        if (label === 'pipeline gate') targets.push('not_registered_probe', 'knowledge_follow_reference')
        for (const [index, name] of targets.entries()) {
          const block = { type: 'tool-call', id: label + ['-local', '-inherited', '-unknown', '-allowed'][index], name, arguments: '{}' }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: block.id, name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'offline fixture' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  for (const plugin of [SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, Tools, Executor]) {
    await ctx.plugin(plugin).await()
  }
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  t.after(async () => {
    resume.resolve()
    cancelResume.resolve()
    for (const handle of handles) await handle.dispose()
    await ctx.fiber.dispose()
  })
  ctx.on('agent/error', ({ error }) => { errors.push(error); opened.reject(error); cancelOpened.reject(error) })
  const scopeOf = trackPromptScopes(ctx)
  const defineProbe = name => defineTool({ name, description: 'Offline restriction probe.', parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'probe output' }] },
    execute: () => { executed.push(name); return 'probe output' } })
  ctx.tools.register(defineProbe('workspace_probe'))
  ctx.tools.register(defineProbe('knowledge_search'), { when: ({ agent }) => Boolean(scopeOf.knowledgeRequest(agent)
    && !knowledgeReferenceSelection(scopeOf.single(agent)?.content)) })
  ctx.tools.register(defineProbe('knowledge_follow_reference'), { when: ({ agent }) => Boolean(scopeOf.knowledgeRequest(agent)
    && knowledgeReferenceSelection(scopeOf.single(agent)?.content)?.query) })

  // Explore the public DSH primitive with synthetic message IDs. Production must also verify the selection receipt.
  const restrictions = new Map()
  ctx.on('agent/inbox/claimed', ({ agent }) => {
    const previous = restrictions.get(agent.session)
    const request = scopeOf.knowledgeRequest(agent)
    if (!request && !previous) return
    const allowed = !request ? [] : knowledgeReferenceSelection(scopeOf.single(agent)?.content)?.query
      ? ['knowledge_follow_reference'] : ['knowledge_search']
    previous?.dispose()
    restrictions.set(agent.session, { allowed, dispose: agent.ctx.tools.restrict({ allow: allowed }) })
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    restrictions.get(session)?.dispose()
    restrictions.delete(session)
  })
  ctx.tools.guard(({ agent, name }) => {
    const active = agent && restrictions.get(agent.session)
    if (!active || active.allowed.includes(name)) return
    guardDenials.push(name)
    return 'Offline Knowledge turn probe denied this tool.'
  })
  ctx.on('tools/pre-execute', (call, next) => {
    earlyCalls.push(call.callId)
    return next()
  })

  async function create() {
    const handle = await ctx.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd: process.cwd() },
      agentOptions: { provider: 'offline', model: 'fixture' } })
    handles.push(handle)
    return handle.agent
  }
  const message = (label, mode) => {
    const id = randomUUID()
    const rpcId = mode ? knowledgePromptPrefix + id.slice(knowledgePromptPrefix.length) : id
    const content = [{ type: 'text', text: label }]
    if (mode === 'reference') content.push({ type: 'text', text: knowledgeReferenceLabel + 'Beacon bay' })
    return createUserMessage({ source: { kind: 'user', rpcId }, content })
  }
  const primary = await create(), concurrent = await create()
  primary.ctx.tools.register(defineProbe('session_local_probe'))
  assert.throws(() => primary.ctx.tools.restrict({ deny: ['run_code'] }), /reserved PTC mode presentation transport/)
  primary.followup(message('selected', 'ordinary'))
  await opened.promise
  concurrent.followup(message('concurrent ordinary'))
  await concurrent.whenIdle()
  primary.steer(message('mixed steer'))
  primary.followup(message('next ordinary'))
  resume.resolve()
  await primary.whenIdle()
  primary.followup(message('reference', 'reference'))
  await primary.whenIdle()
  primary.followup(message('after reference'))
  await primary.whenIdle()

  // A scoped native executor can filter local tool schemas without replacing the inherited root executor.
  const native = new Executor.NativeToolExecutor(ctx)
  const describe = definitions => {
    const restriction = restrictions.get(primary.session)
    return native.describe(restriction ? definitions.filter(tool => restriction.allowed.includes(tool.name)) : definitions)
  }
  const removePresentation = primary.ctx.tools.setExecutor({ describe, execute: input => native.execute(input) })
  primary.followup(message('wrapped', 'reference'))
  await primary.whenIdle()
  primary.followup(message('after wrapped'))
  await primary.whenIdle()

  ctx.on('tools/pre-execute', (call, next) => {
    const restriction = call.agent && restrictions.get(call.agent.session)
    return restriction && !restriction.allowed.includes(call.name)
      ? { kind: 'deny', reason: 'Offline probe denied this call before downstream policies.' } : next()
  }, { prepend: true })
  primary.followup(message('early', 'reference'))
  await primary.whenIdle()
  const laterCalls = []
  ctx.on('tools/pre-execute', (call, next) => { laterCalls.push(call.callId); return next() }, { prepend: true })
  primary.followup(message('later prepend', 'reference'))
  await primary.whenIdle()

  primary.followup(message('cancel scope', 'reference'))
  await cancelOpened.promise
  primary.cancel({ kind: 'user' })
  primary.followup(message('after cancellation'))
  cancelResume.resolve()
  await primary.whenIdle()

  removePresentation()
  const deniedDefinition = defineProbe('denied_probe')
  const denied = name => {
    const restriction = restrictions.get(primary.session)
    return Boolean(restriction && !restriction.allowed.includes(name))
  }
  // The scheduler uses native early rejection for hidden and unknown names before any approval policy.
  const pipeline = new ToolExecutionPipeline(ctx, {
    get: (name, scope, toolSet) => denied(name) ? deniedDefinition : ctx.tools.executable(name, scope, toolSet),
    reject: name => denied(name) ? new Error('Offline Knowledge scope rejected this call.') : undefined,
  })
  const pipelineResults = []
  ctx.on('tools/result', (call, result) => { pipelineResults.push([call.callId, result.isError]) })
  primary.ctx.tools.setExecutor({ describe, execute: input => executeToolBatch(input, pipeline, () => 10) })
  assert.throws(() => primary.ctx.tools.setExecutor(native), /Only one tool executor may be registered/)
  primary.followup(message('pipeline gate', 'reference'))
  await primary.whenIdle()
  primary.followup(message('after pipeline gate'))
  await primary.whenIdle()

  assert.deepEqual(errors, [])
  assert.deepEqual(requests, [
    ['selected', ['knowledge_search', 'session_local_probe']],
    ['concurrent ordinary', ['workspace_probe']],
    ['mixed steer', ['session_local_probe']],
    ['next ordinary', ['session_local_probe', 'workspace_probe']],
    ['reference', ['knowledge_follow_reference', 'session_local_probe']],
    ['reference', ['knowledge_follow_reference', 'session_local_probe']],
    ['after reference', ['session_local_probe', 'workspace_probe']],
    ['after reference', ['session_local_probe', 'workspace_probe']],
    ['wrapped', ['knowledge_follow_reference']],
    ['wrapped', ['knowledge_follow_reference']],
    ['after wrapped', ['session_local_probe', 'workspace_probe']],
    ['early', ['knowledge_follow_reference']],
    ['early', ['knowledge_follow_reference']],
    ['later prepend', ['knowledge_follow_reference']],
    ['later prepend', ['knowledge_follow_reference']],
    ['cancel scope', ['knowledge_follow_reference']],
    ['after cancellation', ['session_local_probe', 'workspace_probe']],
    ['pipeline gate', ['knowledge_follow_reference']],
    ['pipeline gate', ['knowledge_follow_reference']],
    ['after pipeline gate', ['session_local_probe', 'workspace_probe']],
  ])
  assert.deepEqual(guardDenials.sort(), ['session_local_probe', 'session_local_probe', 'workspace_probe'],
    'The guard also sees calls to names omitted from the model request.')
  assert.ok(earlyCalls.includes('wrapped-local'), 'Hiding a schema does not stop the native pre-execute policies from seeing a fabricated call.')
  assert.ok(!earlyCalls.includes('early-local') && !earlyCalls.includes('later prepend-local'))
  assert.deepEqual(laterCalls, ['later prepend-local', 'pipeline gate-allowed'],
    'A later prepended policy sees a listener-denied call and the pipeline-approved call.')
  assert.deepEqual(historicalToolResults, [true, true], 'A scoped tool list does not remove results already in the conversation.')
  const rejectedByPipeline = ['pipeline gate-local', 'pipeline gate-inherited', 'pipeline gate-unknown'].map(id => [id, true])
  assert.deepEqual(pipelineResults, [...rejectedByPipeline, ['pipeline gate-allowed', false]])
  assert.deepEqual(executed, ['session_local_probe', 'knowledge_follow_reference'],
    'The local tool only runs after the restriction expires, and the permitted Knowledge tool still executes through the native pipeline.')
  const toolResults = primary.session.snapshotEvents().filter(event => event.type === 'tool/result')
  assert.deepEqual(toolResults.map(event => [event.data.message.toolCallId, event.data.message.isError]), [
    ['reference-local', true], ['reference-inherited', true], ['after reference-local', false],
    ['wrapped-local', true], ['early-local', true], ['later prepend-local', true],
    ...rejectedByPipeline, ['pipeline gate-allowed', false],
  ])
  assert.ok(primary.session.snapshotEvents().some(event => event.type === 'turn/end' && event.data.reason.kind === 'aborted'))
  assert.equal(restrictions.size, 0)
})

test('the program executor describes run_code with an empty capability list', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body',
    run() { assert.fail('This presentation test must not run a program.') } })
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(Tools).await()
  const executor = new PtcExecutor(ctx)
  const presentation = executor.describe([])
  assert.deepEqual(presentation.schemas.map(tool => tool.name), ['run_code'])
  assert.deepEqual(presentation.knownNames, ['run_code'])
  const unmount = ctx.tools.setExecutor(executor)
  assert.deepEqual((await ctx.systemPrompt.assemble()).tools.map(tool => tool.name), ['run_code'])
  unmount()
  ctx.tools.setExecutor(new Executor.NativeToolExecutor(ctx))
  assert.deepEqual((await ctx.systemPrompt.assemble()).tools, [])
})
