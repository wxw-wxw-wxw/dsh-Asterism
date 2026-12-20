import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const runtimeRoot = fileURLToPath(new URL('../', import.meta.url))
export const manifest = JSON.parse(readFileSync(new URL('./request-pause-v1.json', import.meta.url), 'utf8'))
export const writerManifest = JSON.parse(readFileSync(new URL('./writer-proof-v1.json', import.meta.url), 'utf8'))
const knowledgeToolScopeManifest = JSON.parse(readFileSync(new URL('./knowledge-tool-scope-v1.json', import.meta.url), 'utf8'))
const hash = value => createHash('sha256').update(value).digest('hex')

/** Render exact known text, preserving bytes outside reviewed hunks. Never patch an unknown upstream file. */
function replace(text, hunks, reverse) {
  for (const hunk of reverse ? [...hunks].reverse() : hunks) {
    const before = reverse ? hunk.after : hunk.before, after = reverse ? hunk.before : hunk.after
    if (text.split(before).length !== 2) throw new Error('Patch hunk is not unique')
    text = text.replace(before, () => after)
  }
  return Buffer.from(text, 'utf8')
}

function inside(root, file) {
  const rel = relative(root, file)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** Atomic per file only; a process crash between files is a known mixed state repaired by reapply/revert. */
function atomicWrite(file, bytes) {
  const temporary = file + '.memoryhub-' + randomUUID()
  try { writeFileSync(temporary, bytes, { flag: 'wx' }); renameSync(temporary, file) }
  finally { if (existsSync(temporary)) unlinkSync(temporary) }
}

function editRuntime(runtime, mode, layer, recognizeWriter = false) {
  if (!['status', 'apply', 'revert'].includes(mode)) throw new Error('Invalid patch mode')
  const root = realpathSync(resolve(runtime)), allowed = realpathSync(runtimeRoot)
  if (root !== allowed && !inside(resolve(allowed, '.state'), root)) throw new Error('Runtime must be this checkout or an isolated .state fixture')
  if (recognizeWriter && mode !== 'status') for (const target of writerManifest.targets) {
    const location = resolve(root, target.path)
    if (!existsSync(location)) continue
    const file = realpathSync(location)
    if (!inside(root, file)) throw new Error('Patch target escapes runtime')
    if (hash(readFileSync(file)) === target.patchedSha256) {
      throw new Error('Revert the writer proof layer before changing the pause patch')
    }
  }
  for (const name of new Set(layer.targets.map(target => target.path.split('/')[2]))) {
    const file = realpathSync(resolve(root, 'node_modules/@deepseek-ai', name, 'package.json'))
    if (!inside(root, file) || JSON.parse(readFileSync(file, 'utf8')).version !== layer.runtimeVersion) {
      throw new Error('Pinned runtime version mismatch')
    }
  }
  // Inspect every target before writing any; mixtures of exact known originals/patched files are recoverable.
  const targets = layer.targets.map(target => {
    const file = realpathSync(resolve(root, target.path))
    if (!inside(root, file)) throw new Error('Patch target escapes runtime')
    const bytes = readFileSync(file), currentHash = hash(bytes)
    const original = currentHash === target.originalSha256
    const overlay = recognizeWriter && writerManifest.targets.find(entry => entry.path === target.path)?.patchedSha256 === currentHash
    if (overlay) return { ...target, file, bytes, currentHash, output: bytes, state: 'patched' }
    if (!original && currentHash !== target.patchedSha256) throw new Error('Unknown runtime fingerprint: ' + target.path)
    const output = mode === 'status' || original === (mode === 'revert') ? bytes : replace(bytes.toString('utf8'), target.hunks, !original)
    if (mode !== 'status' && hash(output) !== (mode === 'apply' ? target.patchedSha256 : target.originalSha256)) {
      throw new Error('Rendered patch fingerprint mismatch')
    }
    return { ...target, file, bytes, currentHash, output, state: original ? 'original' : 'patched' }
  })
  const written = []
  try {
    if (mode !== 'status') for (const target of targets) {
      if (hash(readFileSync(target.file)) !== target.currentHash) throw new Error('Runtime changed during patch')
      if (target.bytes.equals(target.output)) continue
      atomicWrite(target.file, target.output)
      written.push(target)
    }
  } catch (error) {
    const failures = []
    for (const target of written.reverse()) {
      try {
        if (hash(readFileSync(target.file)) !== hash(target.output)) throw new Error('Concurrent change blocks rollback')
        atomicWrite(target.file, target.bytes)
      } catch (failure) { failures.push(failure) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Patch failed; inspect known target states before retrying')
    throw error
  }
  return { patchId: layer.id, version: layer.runtimeVersion, mode, changedFiles: written.length,
    targets: targets.map(target => ({ path: target.path, state: mode === 'status' ? target.state : mode === 'apply' ? 'patched' : 'original',
      sha256: hash(mode === 'status' ? target.bytes : target.output) })) }
}

export function patchRuntime(runtime = runtimeRoot, mode = 'status') {
  return editRuntime(runtime, mode, manifest, true)
}

export function patchWriterProof(runtime = runtimeRoot, mode = 'status') {
  if (patchRuntime(runtime).targets.some(target => target.state !== 'patched')) {
    throw new Error('Writer proof requires the reviewed request-pause patch')
  }
  return editRuntime(runtime, mode, writerManifest)
}

export function patchKnowledgeToolScope(runtime = runtimeRoot, mode = 'status') {
  return editRuntime(runtime, mode, knowledgeToolScopeManifest)
}
