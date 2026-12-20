import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { analyzeTurn } from '../plugins/turn-analysis/src/index.ts'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'

/** Reuse the two archived inputs; do not regenerate their preceding context or alter old evidence. */
export async function runTargeted(ctx, route, report, path, signal) {
  const fixtureText = readFileSync(fileURLToPath(new URL('./two-corrections.json', import.meta.url)), 'utf8')
  const fixture = JSON.parse(fixtureText)
  const sourcePath = fileURLToPath(new URL(`../../../evals/results/${fixture.sourceEvidence}`, import.meta.url))
  const sourceText = readFileSync(sourcePath, 'utf8')
  const source = JSON.parse(sourceText)
  const digest = text => createHash('sha256').update(text).digest('hex')
  report.fixtureSha256 = digest(fixtureText)
  report.sourceSha256 = digest(sourceText)
  report.sourceEvidence = fixture.sourceEvidence
  report.historicalAssessment = source.semanticAssessment
  report.noBackendWrites = true
  if (fixture.maximumLogicalCalls !== 2 || fixture.steps.length !== 2) throw new Error('Invalid targeted call limit')
  for (const step of fixture.steps) {
    signal.throwIfAborted()
    if (report.callsStarted >= 2) throw new Error('Targeted analysis call limit reached')
    const previous = source.observations.find(item => item.key === step.key)
    if (!previous) throw new Error('Archived targeted input is missing')
    const input = structuredClone(previous.input)
    const telemetry = { key: step.key, finish: null, usage: null, visibleOutput: '' }
    const metered = { llm: { prepareCall: async (...args) => {
      const prepared = await ctx.llm.prepareCall(...args)
      return { ...prepared, stream: async function* (options) {
        report.analysisSystemPrompt = options.system
        report.promptSha256 = digest(options.system)
        atomicJson(path, report)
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
    try { analyzed = await analyzeTurn(metered as any, input, route, { signal }) }
    catch (error) { report.failure = { key: step.key, message: error.message, telemetry }; throw error }
    report.observations.push({ key: step.key, input, analysis: analyzed.result, telemetry, usage: analyzed.usage })
    delete report.inFlight
    atomicJson(path, report)
  }
  report.mechanicalChecks = {
    twoCalls: report.callsStarted === 2 && report.observations.length === 2,
    sourceUnchanged: digest(readFileSync(sourcePath, 'utf8')) === report.sourceSha256,
    actions: fixture.steps.every(step => report.observations.find(item => item.key === step.key)?.analysis.action === step.expectedAction),
    eventTypes: fixture.steps.every(step => report.observations.find(item => item.key === step.key)?.analysis.event_type === step.expectedEventType),
    outcomes: fixture.steps.every(step => step.expectedOutcome.includes(report.observations.find(item => item.key === step.key)?.analysis.summary.outcome)),
  }
  report.state = Object.values(report.mechanicalChecks).every(Boolean) ? 'mechanical-pass' : 'mechanical-fail'
  report.semanticAssessment = 'pending-review'
}
