import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { analyzeTurn } from '../plugins/turn-analysis/src/index.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { backendJson, streamUrl } from '../plugins/turn-capture/src/processor.ts'
import { makeTurn, flowChecks, expectedFieldChecks } from './four-events.mjs'
import { runTargeted } from './targeted-two.ts'

export const name = 'memoryhub-four-events-eval'
export const inject = ['llm', 'agentDefaultModel']

/** Only the explicit eval runner loads this plugin. An existing start marker forbids re-dispatch. */
export function apply(ctx: Context, config: { directory: string, backendUrl: string, mode?: 'targeted' }) {
  const path = join(config.directory, 'report.json')
  const marker = join(config.directory, 'started.json')
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./four-events.json', import.meta.url)), 'utf8'))
  const abort = new AbortController()
  ctx.effect(() => () => abort.abort())
  const execute = async () => {
    if (existsSync(marker)) return
    writeFileSync(marker, JSON.stringify({ startedAt: new Date().toISOString(), maximumLogicalCalls: config.mode === 'targeted' ? 2 : 5 }), { flag: 'wx' })
    const report: any = { case: config.mode === 'targeted' ? 'engineering-two-corrections-v1' : fixture.id,
      state: 'running', route: null, callsStarted: 0, observations: [],
      syntheticEvidence: true, productionDatabaseTouched: false }
    atomicJson(path, report)
    try {
      const route = ctx.agentDefaultModel.currentSelection()
      report.route = route
      if (!route?.provider || !route?.model) throw new Error('No configured model')
      if (config.mode === 'targeted') {
        await runTargeted(ctx, route, report, path, abort.signal)
        return
      }
      const workspace = join(config.directory, 'synthetic-workspace')
      mkdirSync(workspace)
      const owner = await backendJson(new URL('/projects', config.backendUrl),
        { name: 'Four-events synthetic evaluation', root_path: workspace, capture_enabled: true })
      const project = new URL(`/projects/${owner.id}`, config.backendUrl)
      report.projectId = owner.id
      const sessions = { a: `session-eval-${owner.id}-a`, b: `session-eval-${owner.id}-b` }
      const next = { a: 0, b: 0 }
      let aBeforeB
      for (const step of fixture.steps) {
        abort.signal.throwIfAborted()
        if (report.callsStarted >= 5) throw new Error('Logical analysis call limit reached')
        const state = await backendJson(streamUrl(project, sessions[step.session]))
        const current = state.current_event
        const turn = makeTurn(owner, sessions[step.session], next[step.session], step, route)
        const input = { projectId: owner.id, sessionId: sessions[step.session], turn, current: current ? {
          projectId: owner.id, sessionId: sessions[step.session], title: current.title,
          event_type: current.event_type, summary: JSON.parse(current.working_summary),
        } : null }
        const telemetry: any = { key: step.key, finish: null, usage: null, visibleOutput: '' }
        const metered = { llm: { prepareCall: async (...args) => {
          const prepared = await ctx.llm.prepareCall(...args)
          return { ...prepared, stream: async function* (options) {
            for await (const chunk of prepared.stream(options)) {
              if (chunk.type === 'finish') telemetry.finish = chunk.reason.kind
              if (chunk.type === 'usage') telemetry.usage = chunk.usage
              if (chunk.type === 'text-delta') telemetry.visibleOutput += chunk.text
              yield chunk
            }
          } }
        } } }
        report.callsStarted++
        report.inFlight = { key: step.key, telemetry }
        atomicJson(path, report)
        console.info('[memoryhub-eval] analyzing', step.key)
        let analyzed
        try { analyzed = await analyzeTurn(metered as any, input, route, { signal: abort.signal }) }
        catch (error) { report.failure = { key: step.key, message: error.message, telemetry }; throw error }
        const gate = await backendJson(project)
        const receipt = await backendJson(streamUrl(project, sessions[step.session], '/turns'), {
          source_header: turn.sourceHeader, events: turn.events, project_revision: gate.updated_at,
          expected_previous_end_seq: state.last_end_seq, expected_current_event_id: current?.id ?? null,
          expected_event_updated_at: current?.updated_at ?? null, analysis: analyzed.result,
        })
        next[step.session] = turn.endSeq + 1
        report.observations.push({ key: step.key, session: step.session, input, analysis: analyzed.result,
          receipt, telemetry, usage: analyzed.usage })
        delete report.inFlight
        if (step.key === 'A1') aBeforeB = await backendJson(streamUrl(project, sessions.a))
        if (step.key === 'B1') report.bDidNotChangeA = JSON.stringify(aBeforeB) === JSON.stringify(await backendJson(streamUrl(project, sessions.a)))
        atomicJson(path, report)
      }
      const aRows = report.observations.filter(item => item.session === 'a')
      report.finalAEvents = []
      report.sourcesReadable = true
      for (const row of aRows) {
        report.finalAEvents.push(await backendJson(new URL(`${project}/events/${row.receipt.event_id}`)))
        const sources = await backendJson(new URL(`${project}/events/${row.receipt.event_id}/records`))
        report.sourcesReadable &&= sources.length === row.input.turn.events.length
      }
      report.mechanicalChecks = flowChecks(report, fixture)
      report.expectedFieldChecks = expectedFieldChecks(report.observations, fixture)
      report.state = Object.values(report.mechanicalChecks).every(Boolean) ? 'mechanical-pass' : 'mechanical-fail'
      report.semanticAssessment = 'pending-review'
    } catch (error) {
      report.state = 'failed'
      report.failure ??= { message: error.message }
    } finally {
      report.finishedAt = new Date().toISOString()
      atomicJson(path, report)
      console.info('[memoryhub-eval] finished', report.state)
    }
  }
  // The runner arms this exact run only after the native Host announces its URL.
  // Cordis does not emit an implicit generic 'ready' event for external plugins.
  const timer = setInterval(() => {
    if (!existsSync(join(config.directory, 'execute.json'))) return
    clearInterval(timer)
    void execute()
  }, 100)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
