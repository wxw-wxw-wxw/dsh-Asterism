import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { knowledgePromptPrefix, knowledgeReferenceLabel, promptLibraryPrefix } from '../../prompt-library-id.mjs'

// The browser sources share DSH's existing factory scope and host React.
// There is no dependency bundling or general-purpose build system here.
const desktop = process.argv.includes('--desktop')
const output = new URL(desktop ? '../../desktop-library/lib/' : '../lib/', import.meta.url)
const body = ['client.ts', 'event-detail-client.ts', 'library-overview-client.ts', 'library-management-client.ts', 'workspace-binding-client.ts', 'prompt-send-client.ts', 'session-library-client.ts', 'me-client.ts', 'stellar-scene.ts', 'memory-graph-client.ts', 'knowledge-client.ts']
  .filter(file => !desktop || file !== 'session-library-client.ts')
  .map(file => stripTypeScriptTypes(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')))
  .join('\n')
const bundle = `window.__ModuleLoader__.load({
  id: '${desktop ? 'asterism-desktop-library' : 'memoryhub-dsh-service-bridge'}',
  factory: (require) => {
    const module = { exports: {} };
    const managementOnly = ${desktop};
    const promptLibraryPrefix = ${JSON.stringify(promptLibraryPrefix)};
    const knowledgePromptPrefix = ${JSON.stringify(knowledgePromptPrefix)};
    const knowledgeReferenceLabel = ${JSON.stringify(knowledgeReferenceLabel)};
    ${body}
    return module.exports;
  }
});\n`
new vm.Script(bundle, { filename: 'memoryhub-service-bridge/client.js' })
mkdirSync(output, { recursive: true })
writeFileSync(new URL('client.js', output), bundle)
console.log(`Built ${fileURLToPath(new URL('client.js', output))}`)
