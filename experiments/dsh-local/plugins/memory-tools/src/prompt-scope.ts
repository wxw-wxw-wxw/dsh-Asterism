import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { isKnowledgePromptId, isPromptLibraryId } from '../../prompt-library-id.mjs'

export type PromptScope = string | null | undefined

/** null disables recall for mixed inputs; undefined uses the session default. */
export function trackPromptScopes(ctx: Context) {
  const active = new WeakMap<Agent['session'], { turn: number, ids: Set<string | undefined>, messages: Map<string, UserMessage> }>()
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const source = message.source
    if (source.kind !== 'user') return
    let state = active.get(agent.session)
    if (!state || state.turn !== turn) active.set(agent.session, state = { turn, ids: new Set(), messages: new Map() })
    const rpcId = 'rpcId' in source ? source.rpcId : undefined
    state.ids.add(isPromptLibraryId(rpcId) || isKnowledgePromptId(rpcId) ? rpcId as string : undefined)
    state.messages.set(message.id, message)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') active.delete(session)
  })
  const scope = (agent: Agent): PromptScope => {
    const ids = active.get(agent.session)?.ids
    if (!ids || ids.size === 0) return undefined
    if (ids.size === 1) return ids.values().next().value
    return null
  }
  return Object.assign(scope, {
    hasKnowledge(agent: Agent) {
      const ids = active.get(agent.session)?.ids
      return ids !== undefined && Array.from(ids).some(isKnowledgePromptId)
    },
    single(agent: Agent) {
      const state = active.get(agent.session)
      return state?.messages.size === 1 ? state.messages.values().next().value : undefined
    },
    knowledgeRequest(agent: Agent): object | undefined {
      const state = active.get(agent.session)
      // Use the claimed turn's identity so even a repeated RPC ID starts fresh in a later turn.
      return state?.messages.size === 1 && isKnowledgePromptId(scope(agent)) ? state : undefined
    },
  })
}
