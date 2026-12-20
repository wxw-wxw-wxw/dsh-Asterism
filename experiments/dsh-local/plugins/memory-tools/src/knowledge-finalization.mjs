import { BlockAssembler, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { markerOnly, recover, retryEvidence } from './knowledge-finalization-core.mjs'
import { knowledgeSourceScopes, selectKnowledgeSource } from './knowledge-source-scope.ts'

const markerStart = '<｜｜DSML｜｜ calls>'
const maxBufferedBytes = 24 * 1024
const maxEvents = 4096
const timeoutMs = 45000
const textBlocks = content => content.filter(block => block.type === 'text').map(block => block.text).join('\n')

function currentEvidence(messages, user, answer, toolName) {
  const index = messages.findIndex(message => message.role === 'user' && message.id === user.id)
  if (index < 0 || user.content.some(block => block.type !== 'text')) return null
  const current = messages.slice(index + 1)
  if (current.some(message => message.role === 'user' && message.source?.kind === 'user')) return null
  const calls = [], results = []
  for (const message of current) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        try { calls.push({ id: block.id, name: block.name, args: JSON.parse(block.arguments) }) }
        catch { return null }
      }
    }
    if (message.role === 'tool') {
      results.push({ id: message.toolCallId, error: message.isError, text: textBlocks(message.content) })
    }
  }
  const question = textBlocks(user.content)
  const scopes = knowledgeSourceScopes(user.content[0]?.text ?? '')
  return retryEvidence({ knowledge: true, end: 'completed', answer, results,
    steps: [{ calls }, { finish: 'stop', tools: [], calls: [], receivedResults: results.map(result => result.id) }] }, question,
  args => selectKnowledgeSource(scopes, args.source_product, args.source_release), toolName)
}

export function installKnowledgeFinalization(ctx, { scopes, client, toolFor, observe = () => {} }) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const attempted = new WeakSet()
  ctx.on('llm/stream', async function* (options, next) {
    const agent = options.sessionId && ctx.agents.get(options.sessionId)
    const active = agent && scopes.knowledgeRequest(agent)
    const user = active && scopes.single(agent)
    if (!isAgentLoopRequest(options) || options.purpose !== undefined || options.tools?.length || !active || !user) {
      yield* next()
      return
    }

    const buffered = [], assembler = new BlockAssembler()
    let prefix = '', bytes = 0, passthrough = false, finish
    for await (const event of next()) {
      if (passthrough) { yield event; continue }
      buffered.push(event)
      if (event.type === 'text-delta') prefix += event.text
      if (event.type === 'text-delta' || event.type === 'reasoning-delta') bytes += Buffer.byteLength(event.text)
      const visible = prefix.trimStart()
      // An ordinary first text delta removes the need to hold the rest of its stream.
      if (buffered.length > maxEvents || bytes > maxBufferedBytes || event.type === 'tool-call-delta'
        || event.type === 'block-start' && event.blockType === 'tool-call'
        || visible && !markerStart.startsWith(visible) && !visible.startsWith(markerStart)) {
        passthrough = true
        yield* buffered
        buffered.length = 0
        continue
      }
      assembler.push(event)
      if (event.type === 'finish') finish = event.reason.kind
    }
    if (passthrough) return
    const blocks = assembler.blocks()
    const answer = textBlocks(blocks)
    if (finish !== 'stop' || blocks.some(block => !['text', 'reasoning'].includes(block.type)) || !markerOnly(answer)
      || options.signal?.aborted || scopes.knowledgeRequest(agent) !== active) {
      yield* buffered
      return
    }
    const evidence = currentEvidence(options.messages, user, answer, toolFor(agent))
    const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
    const checkSources = () => client.knowledgeSourcesCurrent(agent, signal, evidence.sources).catch(() => 'unavailable')
    let sourceStatus = evidence ? await checkSources() : 'no_evidence'
    let result
    if (sourceStatus === 'current' && !signal.aborted && scopes.knowledgeRequest(agent) === active && !attempted.has(active)) {
      attempted.add(active)
      const modelSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      try { result = await recover(ctx.llm, { provider: options.provider, model: options.model }, evidence.input, modelSignal) }
      catch { result = { status: modelSignal.aborted ? 'aborted' : 'failed' } }
      sourceStatus = await checkSources()
    }
    observe({ sessionId: options.sessionId, status: sourceStatus === 'current' ? result?.status ?? 'already_attempted' : sourceStatus,
      passages: evidence?.input.passages.length ?? 0,
      originalUsage: assembler.usage, supplementalUsage: result?.usage })
    // DSH also uses this sample to price the native request's context pressure.
    const usage = assembler.usage
    if (signal.aborted || scopes.knowledgeRequest(agent) !== active) {
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'aborted' } }
      return
    }
    const chinese = /\p{Script=Han}/u.test(textBlocks(user.content))
    let finalText = chinese ? '本轮未能生成答复，当前没有可用于补答的文档片段。'
      : 'No answer was produced. This turn has no retrieved passages available for a supplemental answer.'
    if (sourceStatus === 'current') {
      const sources = evidence.input.passages.map(({ citation_id }) => `- \`${citation_id}\``).join('\n')
      const notice = result?.status === 'insufficient_evidence'
        ? (chinese ? '本轮检索到的文档无法回答这个问题。' : 'The retrieved passages do not answer this question.')
        : (chinese ? '本轮补答未完成。已检索到以下文档出处。'
          : 'The supplemental answer did not complete. These sources were retrieved during this turn.')
      finalText = result?.status === 'answered' ? result.answer : `${notice}\n\n${sources}`
    } else if (evidence) {
      finalText = chinese ? '本轮未能确认检索到的文档仍可使用。请重新提问以获取当前版本的原文。'
        : 'The retrieved sources could not be confirmed. Ask again to retrieve the current versions.'
    }
    yield { type: 'text-delta', index: 0, text: finalText }
    if (usage) yield { type: 'usage', usage }
    // A replacement response must not carry the discarded response's provider replay envelope.
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { prepend: true })
}
