import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

/** Synthetic visible evidence, explicitly labelled; it is not a real user DSH transcript. */
export function makeTurn(owner, sessionId, start, step, route) {
  const events = []
  const append = (type, data, surfaceOp) => {
    const seq = start + events.length
    events.push({ type, data, seq, time: 1700000000000 + seq, ...(surfaceOp ? { surfaceOp } : {}) })
  }
  const assistant = content => append('assistant/message', { turn: step.turn, step: 1, stream: [],
    message: createAssistantMessage({ source: { provider: 'fixture', model: 'synthetic-evidence' }, content }) }, 'append')
  append('turn/start', { turn: step.turn })
  append('step/start', { turn: step.turn, step: 1 })
  append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: step.human }] }), 'append')
  if (step.tool) {
    const callId = `fixture-${step.key}`
    assistant([{ type: 'tool-call', id: callId, name: step.tool.name, arguments: step.tool.arguments }])
    append('tool/call', { turn: step.turn, step: 1, callId, name: step.tool.name, arguments: step.tool.arguments })
    append('tool/result', { turn: step.turn, step: 1,
      message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: step.tool.output }] }) }, 'append')
  }
  assistant([{ type: 'text', text: step.assistant }])
  append('step/end', { turn: step.turn, step: 1 })
  append('turn/end', { turn: step.turn, reason: { kind: 'completed' } })
  return { version: 1, projectId: owner.id, sourceHeader: { version: 4, id: sessionId,
    cwd: owner.root_path, createdAt: 1700000000000, isSeeded: false, memoryhubFixture: 'engineering-four-events-v1' },
    turn: step.turn, startSeq: start, endSeq: events.at(-1).seq, endReason: 'completed', events, modelSelection: route }
}

/** Mechanical checks only. Semantic assessment is separately recorded against the frozen rubric. */
export function flowChecks(report, fixture) {
  const rowsA = report.observations.filter(item => item.session === 'a')
  const allSummariesA = JSON.stringify(rowsA.map(item => item.analysis.summary))
  return {
    fiveCalls: report.callsStarted === 5 && report.observations.length === 5,
    actions: JSON.stringify(report.observations.map(item => item.analysis.action)) === JSON.stringify(fixture.expectedActions),
    fourAEvents: new Set(rowsA.map(item => item.receipt.event_id)).size === 4,
    phases: JSON.stringify(report.finalAEvents?.map(item => item.phase)) === JSON.stringify(fixture.expectedAPhases),
    firstStillIncomplete: ['incomplete', 'unverified'].includes(report.finalAEvents?.[0]?.summary?.outcome),
    oldSummaryUnchanged: JSON.stringify(report.finalAEvents?.[0]?.summary) === JSON.stringify(rowsA[0]?.analysis.summary),
    bDidNotChangeA: report.bDidNotChangeA === true,
    noBMarkerInA: !allSummariesA.includes('B_ONLY_') && !allSummariesA.includes('条形码'),
    lastUnimplemented: ['incomplete', 'unverified'].includes(rowsA.at(-1)?.analysis.summary.outcome),
    sourcesReadable: report.sourcesReadable === true,
  }
}

export function expectedFieldChecks(observations, fixture) {
  return fixture.steps.flatMap(step => {
    const actual = observations.find(item => item.key === step.key)?.analysis
    return [
      { key: step.key, field: 'event_type', expected: step.expectedEventType,
        actual: actual?.event_type ?? null, passed: actual?.event_type === step.expectedEventType },
      { key: step.key, field: 'outcome', expected: step.expectedOutcome,
        actual: actual?.summary.outcome ?? null, passed: step.expectedOutcome.includes(actual?.summary.outcome) },
    ]
  })
}
