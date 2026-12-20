import { parseArgs } from 'node:util'
import { patchWriterProof } from '../native-patches/request-pause.mjs'

const { values } = parseArgs({ options: { mode: { type: 'string', default: 'status' }, runtime: { type: 'string' } } })
console.log(JSON.stringify(patchWriterProof(values.runtime, values.mode)))
