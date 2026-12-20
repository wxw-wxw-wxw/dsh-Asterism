import { MAX_OUTPUT_BYTES } from '../plugins/memory-tools/src/client.ts'

/** Offer a separate event-level lookup without changing the native turn cursor. */
export function withTurnFollowup(result, eventId, restrictedToTurn = false, queryFirst = false) {
  const data = result?.data
  if (restrictedToTurn || typeof eventId !== 'string' || data?.event_id !== eventId
    || result.truncated !== false || data.read_scope?.kind !== 'turn_source' || data.at_end_of_range !== true || data.next !== null
    || !(result.status === 'ok' && data.format === 'visible_source'
      || result.status === 'empty' && data.reason_code === 'end_of_requested_scope')) return result
  const hinted = { ...result, data: { ...data, event_followup: {
    request: { event_id: eventId, mode: 'source' },
    note: queryFirst
      ? 'Only this turn ended. If a requested detail still lacks evidence and other turns are allowed, first call memory_read with this request plus query set to a short literal clue for the missing detail. Choose a term for the unanswered part. Use an event read without query only if the targeted lookup still leaves the detail unresolved.'
      : 'Only this turn ended. If a requested fact still lacks evidence and the user allows other turns, call memory_read with this request and a short literal clue for the missing fact (for example, 复核范围). Omit the clue only if you need to browse the same event.',
  } } }
  return Buffer.byteLength(JSON.stringify(hinted)) <= MAX_OUTPUT_BYTES ? hinted : result
}

export function exactTurnRead(scope, name, args) {
  return name === 'memory_read' && args?.event_id === scope.event_id && args.session_id === scope.session_id
    && args.end_seq === scope.end_seq && (args.mode === undefined || args.mode === 'source')
}
