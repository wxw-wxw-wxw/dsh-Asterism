import { MAX_CHECKPOINT_RECEIPTS, OPERATION_CHECKPOINT_MODE } from '../../../evals/history-exit.mjs'
import { operationClient, inSession } from '../../operation-readback/src/client.mjs'
import { operationHash, eventPayloadHash, SOURCE_KIND } from '../../operation-readback/src/index.mjs'
import { fail } from './source.mjs'

/** Only durable receipts can supply prior production evidence to the existing planner. */
export async function withCommittedCheckpoints(source, options) {
  const input = { ...source.input, checkpoint_mode: OPERATION_CHECKPOINT_MODE, checkpoint_receipts: [] }
  const native = input.snapshot.events.filter(event => event.data?.source?.kind === SOURCE_KIND)
  if (native.length > MAX_CHECKPOINT_RECEIPTS) fail('production_checkpoint_limit')
  const client = operationClient(options)
  const planningBases = {}, parents = []
  for (const event of native) {
    const metadata = event.data.source, id = metadata.operation_id
    if (parents.includes(id) || !inSession(metadata, options) || event.type !== 'user/message'
      || event.surfaceOp?.op !== 'replace') fail('invalid_production_checkpoint')
    const receipt = await client.resolution(id), evidence = await client.evidence(id)
    const basis = evidence?.body?.planning_input
    if (!inSession(receipt, options) || receipt.operation_id !== id || receipt.state !== 'committed'
      || receipt.observed_seq !== event.seq || receipt.observed_event_sha256 !== operationHash(event)
      || receipt.observed_payload_sha256 !== eventPayloadHash(event)
      || receipt.evidence_sha256 !== metadata.evidence_sha256 || evidence?.evidence_sha256 !== receipt.evidence_sha256
      || evidence.hash_format !== 'python-json-v1' || evidence.evidence_only !== true
      || evidence?.operation_id !== id || evidence.body?.operation_id !== id
      || evidence.body.candidate_event_id !== metadata.event_id || basis?.checkpoint_mode !== OPERATION_CHECKPOINT_MODE
      || metadata.base_input_sha256 !== operationHash(basis)) fail('unverified_production_checkpoint')
    input.checkpoint_receipts.push({ version: 1, operation_id: id, checkpoint_seq: event.seq,
      evidence_sha256: receipt.evidence_sha256, base_input_sha256: metadata.base_input_sha256,
      candidate_sha256: metadata.candidate_sha256, checkpoint_event_sha256: receipt.observed_event_sha256 })
    planningBases[metadata.base_input_sha256] = basis
    parents.push(id)
  }
  return { ...source, input, parents, preflightOptions: { planningBases } }
}
