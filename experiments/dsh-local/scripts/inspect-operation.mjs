import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { inspectOperation } from '../plugins/operation-readback/src/index.mjs'

const { values } = parseArgs({ options: {
  'project-id': { type: 'string' }, 'session-id': { type: 'string' }, 'operation-id': { type: 'string' },
  'storage-root': { type: 'string' }, 'backend-url': { type: 'string', default: 'http://127.0.0.1:8000' },
  compression: { type: 'string', default: 'zstd' },
} })
const root = values['storage-root']
if (!root || !isAbsolute(root) || !statSync(root).isDirectory()) throw new Error('An existing absolute JSONL storage root is required')
if (!['none', 'zstd'].includes(values.compression)) throw new Error('Unsupported JSONL compression')
const ctx = new Context()
try {
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(Persistence, { root, compression: values.compression }).await()
  const report = await inspectOperation(ctx.sessionPersistence, {
    backendUrl: values['backend-url'], projectId: values['project-id'], sessionId: values['session-id'],
    operationId: values['operation-id'], signal: AbortSignal.timeout(15000),
  })
  console.log(JSON.stringify(report))
} finally { await ctx.fiber.dispose() }
