import { parseArgs } from 'node:util'
import { patchRuntime } from '../native-patches/request-pause.mjs'

const { values } = parseArgs({ options: { mode: { type: 'string', default: 'status' }, runtime: { type: 'string' } } })
console.log(JSON.stringify(patchRuntime(values.runtime, values.mode)))
