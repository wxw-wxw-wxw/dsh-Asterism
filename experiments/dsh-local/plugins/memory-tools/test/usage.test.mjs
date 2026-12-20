import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { toolObservations, usageStream } from '../src/usage.ts'

test('a batch of originals creates one source read receipt for its event', () => {
  const projectId = '00000000-0000-0000-0000-000000000001'
  const eventId = '00000000-0000-0000-0000-000000000002'
  const text = JSON.stringify({ status: 'ok', data: { project_id: projectId, event_id: eventId,
    format: 'visible_sources', records: [{ text: 'PRIVATE_A' }, { text: 'PRIVATE_B' }] } })
  const result = toolObservations(projectId, 'session-1', 'call-1', text, false)
  assert.equal(result.length, 1)
  assert.equal(result[0].kind, 'source_read')
  assert.equal(result[0].event_id, eventId)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/)
})

test('the stream confirms fresh tool results only after a successful native model response', async t => {
  const projectId = '00000000-0000-0000-0000-000000000001'
  const eventId = '00000000-0000-0000-0000-000000000002'
  const recorded = []
  const server = createServer(async (request, response) => {
    assert.equal(request.url, `/projects/${projectId}/event-usage`)
    const buffers = []
    for await (const chunk of request) buffers.push(chunk)
    recorded.push(...JSON.parse(Buffer.concat(buffers)).observations)
    response.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const project = new URL(`http://127.0.0.1:${server.address().port}/projects/${projectId}`)
  const observer = usageStream(project, projectId, new AbortController().signal)
  const text = JSON.stringify({ status: 'ok', data: { project_id: projectId, events: [{ event_id: eventId, summary: 'PRIVATE' }] } })
  const tool = { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text }] }
  const options = { sessionId: 'session-1', messages: [{ role: 'assistant' }, tool] }
  const finish = kind => async function* () { yield { type: 'finish', reason: { kind } } }
  const run = async (options, next) => { for await (const chunk of observer(options, next)) assert.equal(chunk.type, 'finish') }
  await run(options, finish('stop'))
  const native = markAgentLoopRequest(options)
  await run(native, finish('error'))
  await run(native, finish('aborted'))
  await run(markAgentLoopRequest({ ...options, messages: [...options.messages, { role: 'assistant' }] }), finish('stop'))
  assert.deepEqual(recorded, [])
  await run(native, finish('stop'))
  const observed = toolObservations(projectId, 'session-1', 'call-1', text, false)
  assert.deepEqual(recorded, [{ ...observed[0], submitted: true }])
  assert.equal(recorded[0].kind, 'search_hit')
  assert.ok(!JSON.stringify(recorded).includes('PRIVATE'))
})
