import { createHash } from 'node:crypto'
import { isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SOURCE_KIND } from '../../operation-readback/src/index.mjs'
import { recordUsage } from '../../usage-client.mjs'
import { MAX_OUTPUT_BYTES } from './client.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const sessionPattern = /^[a-zA-Z0-9_-]{1,255}$/
const completed = new Set(['stop', 'tool-calls', 'max-tokens'])

export function toolObservations(projectId: string, sessionId: string, callId: string, text: string, submitted: boolean) {
  if (!sessionPattern.test(sessionId) || !callId || Buffer.byteLength(text) > MAX_OUTPUT_BYTES) return []
  let result
  try { result = JSON.parse(text) } catch { return [] }
  const data = result?.data
  if (result?.status !== 'ok' || data?.project_id !== projectId) return []
  const kind = Array.isArray(data.events) ? 'search_hit'
    : data.format === 'summary_json' ? 'summary_read' : ['visible_source', 'visible_sources'].includes(data.format) ? 'source_read' : null
  if (!kind) return []
  const ids = kind === 'search_hit' ? data.events.slice(0, 3).map(hit => hit?.event_id) : [data.event_id]
  const observation_id = createHash('sha256').update(JSON.stringify([sessionId, callId, text])).digest('hex')
  return [...new Set(ids)].filter((id): id is string => typeof id === 'string' && uuid.test(id))
    .map(event_id => ({ kind, event_id, observation_id, session_id: sessionId, submitted }))
}

/** Observe native, immutable loop envelopes. Prior tool output carried as history is not a new submission. */
export function usageStream(project: URL, projectId: string, stopped: AbortSignal) {
  const recordedReferences = new Set<string>()
  return (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
    const sessionId = options.sessionId
    if (!isAgentLoopRequest(options) || !sessionId || !sessionPattern.test(sessionId) || stopped.aborted) return next()
    const references = options.messages.flatMap(message => {
      if (message.role !== 'user' || message.source.kind !== SOURCE_KIND) return []
      const source = message.source as { project_id?: string, session_id?: string, event_id?: string, operation_id?: string }
      return source.project_id === projectId && source.session_id === sessionId && source.event_id && uuid.test(source.event_id)
        && source.operation_id && uuid.test(source.operation_id) && !recordedReferences.has(source.operation_id)
        ? [{ kind: 'checkpoint_reference', event_id: source.event_id, observation_id: source.operation_id, session_id: sessionId }]
        : []
    })
    const tools = []
    for (let index = options.messages.length - 1; index >= 0; index--) {
      const message = options.messages[index]
      if (message.role === 'assistant') break
      if (message.role === 'tool' && !message.isError && message.content.length === 1 && message.content[0].type === 'text') {
        tools.push(...toolObservations(projectId, sessionId, message.toolCallId, message.content[0].text, true))
      }
    }
    const distinct = new Map([...tools, ...references].map(item => [item.event_id + ':' + item.observation_id, item]))
    const observations = [...distinct.values()]
    if (!observations.length) return next()
    return (async function* () {
      let finish = ''
      for await (const chunk of next()) {
        if (chunk.type === 'finish') finish = chunk.reason.kind
        yield chunk
      }
      if (!completed.has(finish) || options.signal?.aborted || stopped.aborted) return
      const deadline = AbortSignal.timeout(800)
      const signal = AbortSignal.any(options.signal ? [options.signal, stopped, deadline] : [stopped, deadline])
      for (let index = 0; index < observations.length; index += 32) {
        if (signal.aborted) break
        const batch = observations.slice(index, index + 32)
        if (!await recordUsage(project, batch, signal)) continue
        for (const item of batch) if (item.kind === 'checkpoint_reference') recordedReferences.add(item.observation_id)
      }
      // SQLite is the durable deduplicator. This small cache only avoids repeated local requests.
      while (recordedReferences.size > 256) recordedReferences.delete(recordedReferences.values().next().value!)
    })()
  }
}
