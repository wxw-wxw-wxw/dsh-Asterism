import { parseArgs } from 'node:util'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CaptureJournal } from '../src/journal.ts'
import { projectUrl } from '../src/index.ts'
import { acknowledge, jobPath, receiptFor } from '../src/processor.ts'

const { values } = parseArgs({ options: {
  'project-id': { type: 'string' }, 'session-id': { type: 'string' }, 'end-seq': { type: 'string' },
  'state-directory': { type: 'string', default: fileURLToPath(new URL('../../../.state/capture/', import.meta.url)) },
  'backend-url': { type: 'string', default: 'http://127.0.0.1:8000' },
} })
const end = Number(values['end-seq'])
if (!values['project-id'] || !values['session-id'] || values['end-seq'] === undefined || !Number.isSafeInteger(end) || end < 0) {
  throw new Error('Specify project-id, session-id and end-seq; stop the owning DSH capture process first.')
}
// The normal ownership lock rejects this command while a collector is still live.
const journal = new CaptureJournal(values['state-directory'], values['project-id'])
try {
  const turn = journal.pending().find(item => item.sourceHeader.id === values['session-id'] && item.endSeq === end)
  if (!turn) throw new Error('No matching pending turn.')
  const receipt = await receiptFor(projectUrl(values['backend-url'], values['project-id']), turn)
  if (receipt) {
    acknowledge(journal, turn)
    console.info('已确认该轮写入或删除，仅清理暂存；不会重新调用模型。')
  } else {
    const path = jobPath(journal, turn)
    const job = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
    if (job?.state === 'ready') console.info('已有成功分析结果，重启后将直接重试写入。')
    else {
      if (existsSync(path)) unlinkSync(path)
      console.info('已允许该轮重新分析；下次启用处理时可能新增一次模型费用。原文保留。')
    }
  }
} finally { journal.close() }
