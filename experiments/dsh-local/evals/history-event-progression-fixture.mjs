import { randomUUID } from 'node:crypto'
import { checkpointFixture, applySyntheticCheckpoint } from './history-checkpoints-fixture.mjs'

/** Four or more topics provide an older successor outside the two-event retention window. */
export async function eventProgressionFixture({ eventCount = 4, ...options } = {}) {
  const fixture = await checkpointFixture({ ...options, eventCount })
  // Modify detached synthetic sources before planning; the fixture's native session remains intact.
  const input = structuredClone(fixture.input)
  for (const row of input.archive.events.slice(1, -2)) {
    const seq = input.archive.records.find(record => record.event_id === row.id
      && record.raw_event.type === 'user/message' && record.raw_event.data.source?.kind === 'user').event_seq
    input.snapshot.events[seq].data.content[0].text = 'SYNTHETIC_SUCCESSOR_DETAIL: next archived topic. '.repeat(200)
    input.archive.records.find(record => record.event_seq === seq).raw_event = structuredClone(input.snapshot.events[seq])
  }
  return { ...fixture, input }
}

/** Advance only a detached copy; callers explicitly retain the independent original planning bases. */
export function applyProgressionCheckpoint(input, planningBases = {}) {
  const operation = applySyntheticCheckpoint(input, randomUUID(), { planningBases })
  return { ...operation, planningBases: { ...planningBases,
    [operation.previous_preview.input_sha256]: operation.planning_base } }
}
