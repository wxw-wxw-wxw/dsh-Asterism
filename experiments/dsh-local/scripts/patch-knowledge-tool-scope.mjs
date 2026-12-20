import { parseArgs } from 'node:util'
import { patchKnowledgeToolScope } from '../native-patches/request-pause.mjs'

const { values } = parseArgs({ options: { mode: { type: 'string', default: 'status' }, runtime: { type: 'string' } } })
console.log(JSON.stringify(patchKnowledgeToolScope(values.runtime, values.mode)))
