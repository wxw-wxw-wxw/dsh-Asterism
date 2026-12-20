import { defineTool } from '@deepseek-ai/dsh-tools'
import { KNOWLEDGE_SEARCH_LIMIT_NOTE, SessionMemoryClient } from '../plugins/memory-tools/src/client.ts'
import { followReference } from '../plugins/memory-tools/src/knowledge-reference.mjs'
import { trackPromptScopes } from '../plugins/memory-tools/src/prompt-scope.ts'

export const name = 'asterism-knowledge-dependent-search-prototype'
export const inject = ['tools', 'workingDirectory', 'memoryhubLibraryBackend', 'systemPrompt']

const toolName = 'knowledge_search'
const referenceToolName = 'knowledge_follow_reference'
const waitNote = 'This search was held without using a search slot. Read the first result and decide which search to submit next.'
export const RESERVE_FOLLOWUP_DESCRIPTION = 'Set true only if this search must discover a currently unknown identifier '
  + 'needed to write the next query. Send this search by itself and wait for the result. '
  + 'When you can write both queries using information already available, omit this parameter or set it to false and search in parallel.'

/** Inspect committed native call batches before passing an allowed search to the existing client. */
export function apply(ctx, { followReferenceLookup = false } = {}) {
  const scopes = trackPromptScopes(ctx)
  const client = new SessionMemoryClient(() => ctx.memoryhubLibraryBackend(),
    agent => ctx.workingDirectory.get(agent.session), scopes, undefined, scopes.knowledgeRequest)
  const steps = new WeakMap()
  ctx.effect(() => () => client.stop())
  ctx.on('agent/pre-step', ({ agent }, next) => {
    const request = scopes.knowledgeRequest(agent)
    if (request) steps.set(agent.session, { request, batch: null })
    else steps.delete(agent.session)
    return next()
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/end' || event.type === 'turn/end') {
      steps.delete(session)
      return
    }
    const state = steps.get(session)
    if (!state || event.type !== 'assistant/message' || event.data.interrupted) return
    const calls = new Set()
    const reservations = []
    const referenceCalls = []
    for (const block of event.data.message.content) {
      if (block.type !== 'tool-call' || block.name !== toolName && !(followReferenceLookup && block.name === referenceToolName)) continue
      if (calls.has(block.id)) {
        state.batch = null
        return
      }
      calls.add(block.id)
      if (block.name === referenceToolName) {
        referenceCalls.push(block.id)
        continue
      }
      // Invalid JSON is left to the native executor to reject.
      try {
        if (JSON.parse(block.arguments)?.reserve_followup === true) reservations.push(block.id)
      } catch {}
    }
    state.batch = { calls, reservations, referenceCalls }
  })

  ctx.systemPrompt.context({
    name: 'asterism-prototype-knowledge-search-budget', order: 300, interpolate: false, required: true,
    text: ({ agent }) => agent && client.knowledgeBudgetExhausted(agent) ? KNOWLEDGE_SEARCH_LIMIT_NOTE : '',
  })
  const output = { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] }
  function batchFor(exec) {
    const state = exec.agent && steps.get(exec.agent.session)
    if (state?.batch?.calls.has(exec.callId) && state.request === scopes.knowledgeRequest(exec.agent) && !exec.parent) return state
  }
  ctx.tools.register(defineTool({
    name: toolName,
    description: 'Search Knowledge with up to two searches per message. The optional reserve_followup flag '
      + 'reserves the next search for a query that needs a currently unknown identifier.',
    parameters: {
      query: { type: 'string', required: true },
      cross_language: { type: 'boolean' },
      reserve_followup: { type: 'boolean', description: RESERVE_FOLLOWUP_DESCRIPTION },
    },
    output,
    execute: (args, exec) => {
      const state = batchFor(exec)
      if (!state) return { status: 'scope_denied' }
      const { agent, callId, signal } = exec
      const { reservations, referenceCalls } = state.batch
      if (referenceCalls.length) {
        return { status: 'reference_lookup_owns_batch',
          note: 'The explicit reference lookup owns this batch. This search used no search slot.' }
      }
      if (reservations.length > 1) return { status: 'ambiguous_dependency',
        note: 'Multiple searches declared a dependency in the same batch. Submit one first search. These calls used no search slots.' }
      if (reservations.length === 1 && reservations[0] !== callId) {
        return { status: 'waiting_for_first_search_result', note: waitNote }
      }
      if (typeof args.query !== 'string' || args.cross_language !== undefined && typeof args.cross_language !== 'boolean'
        || args.reserve_followup !== undefined && typeof args.reserve_followup !== 'boolean') {
        return { status: 'invalid_arguments' }
      }
      return client.knowledge(agent, signal, args.query, args.cross_language === true)
    },
  }), { when: async ({ agent, signal }) => await client.knowledge(agent, signal) === true })

  if (followReferenceLookup) ctx.tools.register(defineTool({
    name: referenceToolName,
    description: 'In one call, search for a directory entry by name, then use its unique literal identifier to find the referenced record. '
      + 'Start with both search slots available. Use ordinary search for independent facts.',
    parameters: { query: { type: 'string', required: true, description: 'Short name or phrase for the directory search.' } },
    output,
    execute: async (args, exec) => {
      const state = batchFor(exec)
      if (!state) return { status: 'scope_denied' }
      if (state.batch.referenceCalls.length !== 1) {
        return { status: 'ambiguous_reference_lookup', note: 'Submit one explicit reference lookup. These calls used no search slots.' }
      }
      if (client.knowledgeSearchSlotsRemaining(exec.agent) !== 2) return { status: 'insufficient_search_budget' }
      if (typeof args.query !== 'string') return { status: 'invalid_arguments' }
      const stillInScope = () => state.request === scopes.knowledgeRequest(exec.agent) && !exec.signal.aborted
      return followReference(term => client.knowledge(exec.agent, exec.signal, term), stillInScope, args.query,
        () => client.knowledgeSearchSlotsRemaining(exec.agent), matches => client.knowledgeSourcesCurrent(exec.agent, exec.signal, matches))
    },
  }), { when: async ({ agent, signal }) => client.knowledgeSearchSlotsRemaining(agent) === 2
    && await client.knowledge(agent, signal) === true })
}
