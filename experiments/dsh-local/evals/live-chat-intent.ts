import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage, LlmError, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { classifyPrompt } from '../plugins/memory-tools/src/prompt-intent.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'

export const name = 'memoryhub-chat-intent-eval'
export const inject = ['llm', 'agentDefaultModel']

const limit = 9
const deadlineMs = 3500
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
type Intent = Awaited<ReturnType<typeof classifyPrompt>>
type Fixture = { cases: { id: string, query: string, intent: Intent, manual_search?: string[] }[] }
type Observation = {
  id: string, expected: Intent, actual: Intent, elapsedMs: number,
  finish: string | null, usage: TokenUsage | null, status: 'completed' | 'timeout' | 'provider-error',
  label: Intent | null, errorCode?: string,
}

/** Measure the production classifier without starting an Agent turn or opening a memory database. */
export function apply(ctx: Context, config: { directory: string }) {
  const fixtureText = readFileSync(new URL('../../../evals/cases/session-library-intent-zh.json', import.meta.url), 'utf8')
  const { cases }: Fixture = JSON.parse(fixtureText)
  if (cases.length !== limit || new Set(cases.map(item => item.id)).size !== limit) throw new Error('Invalid fixed intent fixture')
  const path = join(config.directory, 'report.json')
  const stop = new AbortController()
  const timer = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute.json'))) return
    clearInterval(timer)
    void execute()
  }, 100)
  timer.unref()
  ctx.effect(() => () => { clearInterval(timer); stop.abort() })

  async function execute() {
    writeFileSync(join(config.directory, 'started.json'), JSON.stringify({ limit }), { flag: 'wx' })
    const selection = ctx.agentDefaultModel.currentSelection()
    const report = {
      fixtureSha256: digest(fixtureText), classifierSha256: digest(readFileSync(
        new URL('../plugins/memory-tools/src/prompt-intent.ts', import.meta.url), 'utf8')),
      startedAt: new Date().toISOString(), finishedAt: null as string | null, state: 'running',
      limit, deadlineMs, callsStarted: 0, route: selection ?? null,
      classificationEffort: null as string | null, observations: [] as Observation[], failure: null as string | null,
      failureAt: null as string | null,
    }
    const save = () => atomicJson(path, report)
    save()
    let stage = 'select-model'
    try {
      if (!selection?.provider || !selection.model) throw new Error('no-configured-model')
      for (const item of cases) {
        stage = 'prepare-case'
        stop.signal.throwIfAborted()
        const row: Observation = { id: item.id, expected: item.intent, actual: 'uncertain', elapsedMs: 0,
          finish: null, usage: null, status: 'completed', label: null }
        let output = ''
        const llm: Pick<Context['llm'], 'prepareCall'> = {
          async prepareCall(...args) {
            const prepared = await ctx.llm.prepareCall(...args)
            report.classificationEffort = prepared.config.reasoningEffort ?? null
            return { ...prepared, async *stream(options) {
              report.callsStarted++
              save()
              for await (const chunk of prepared.stream(options)) {
                if (chunk.type === 'finish') row.finish = chunk.reason.kind
                if (chunk.type === 'usage') row.usage = chunk.usage
                if (chunk.type === 'text-delta' && output.length < 128) output += chunk.text.slice(0, 128)
                yield chunk
              }
            } }
          },
        }
        const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: item.query }] })
        const agent = { session: { id: randomUUID() } } as Agent
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(deadlineMs)])
        const started = performance.now()
        stage = 'classify-case'
        try {
          row.actual = await classifyPrompt({ llm: llm as Context['llm'] }, agent, message, selection, signal)
        } catch (error) {
          row.status = signal.aborted && !stop.signal.aborted ? 'timeout' : 'provider-error'
          if (error instanceof LlmError) row.errorCode = error.code
          else if (error instanceof Error) row.errorCode = error.name
        } finally {
          row.elapsedMs = Math.round(performance.now() - started)
          const label = output.trim()
          if (row.finish === 'stop' && /^(CHAT|PROJECT|UNCERTAIN)$/.test(label)) row.label = label.toLowerCase() as Intent
          report.observations.push(row)
          save()
          console.info('[memoryhub-chat-intent-eval]', item.id, row.status, row.actual, row.elapsedMs)
        }
        if (row.status === 'provider-error') throw new Error('provider-error')
      }
      report.state = 'complete'
    } catch (error) {
      report.state = 'failed'
      report.failure = error instanceof Error && ['no-configured-model', 'provider-error'].includes(error.message)
        ? error.message : error instanceof Error ? error.name : 'evaluation-interrupted'
      report.failureAt = stage
    } finally {
      report.finishedAt = new Date().toISOString()
      save()
    }
  }
}
