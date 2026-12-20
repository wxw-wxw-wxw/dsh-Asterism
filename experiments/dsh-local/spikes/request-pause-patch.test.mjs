import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { manifest, patchKnowledgeToolScope, patchRuntime, patchWriterProof, runtimeRoot, writerManifest } from '../native-patches/request-pause.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
function fixture() {
  const root = join(runtimeRoot, '.state', 'request-pause-patch-' + randomUUID())
  const targets = [...manifest.targets, ...writerManifest.targets]
  const files = new Set(targets.flatMap(item => [item.path, item.path.split('/').slice(0, 3).join('/') + '/package.json']))
  for (const file of files) { const target = join(root, file); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(runtimeRoot, file), target) }
  if (patchRuntime(root).targets.every(target => target.state === 'patched')) patchWriterProof(root, 'revert')
  return root
}
const contents = root => manifest.targets.map(target => readFileSync(join(root, target.path)))

test('guarded native patch applies idempotently and restores exact upstream bytes', () => {
  const root = fixture()
  patchRuntime(root, 'revert')
  const originals = contents(root)
  assert.deepEqual(originals.map(hash), manifest.targets.map(target => target.originalSha256))
  assert.equal(patchRuntime(root, 'apply').changedFiles, 3)
  assert.equal(patchRuntime(root, 'apply').changedFiles, 0)
  assert.deepEqual(contents(root).map(hash), manifest.targets.map(target => target.patchedSha256))
  assert.equal(patchRuntime(root, 'revert').changedFiles, 3)
  assert.equal(patchRuntime(root, 'revert').changedFiles, 0)
  assert.deepEqual(contents(root), originals)
})

test('unknown text in one target rejects the whole patch before any write', () => {
  const root = fixture(); patchRuntime(root, 'revert')
  const last = join(root, manifest.targets.at(-1).path)
  writeFileSync(last, readFileSync(last, 'utf8') + '\nUNKNOWN_LOCAL_CHANGE\n')
  const before = contents(root)
  assert.throws(() => patchRuntime(root, 'apply'), /Unknown runtime fingerprint/)
  assert.deepEqual(contents(root), before)
})

for (const name of ['dsh-agent', 'dsh-agent-loop']) test('wrong pinned ' + name + ' version refuses mutation', () => {
  const root = fixture(), file = join(root, 'node_modules/@deepseek-ai', name, 'package.json')
  const value = JSON.parse(readFileSync(file, 'utf8')); value.version = '0.0.0-unknown'; writeFileSync(file, JSON.stringify(value))
  const before = contents(root)
  assert.throws(() => patchRuntime(root, 'revert'), /version mismatch/)
  assert.deepEqual(contents(root), before)
})

test('mixed exact known states can be repaired in either direction', () => {
  const root = fixture(); patchRuntime(root, 'apply')
  const first = readFileSync(join(root, manifest.targets[0].path))
  patchRuntime(root, 'revert'); writeFileSync(join(root, manifest.targets[0].path), first)
  assert.deepEqual(patchRuntime(root).targets.map(item => item.state), ['patched', 'original', 'original'])
  assert.equal(patchRuntime(root, 'apply').changedFiles, 2)
  patchRuntime(root, 'revert')
  assert.deepEqual(contents(root).map(hash), manifest.targets.map(target => target.originalSha256))
})

test('patch mode and write root are explicitly bounded', () => {
  assert.throws(() => patchRuntime(runtimeRoot, 'unknown'), /mode/)
  assert.throws(() => patchRuntime(resolve(runtimeRoot, '../..'), 'apply'), /checkout or an isolated/)
})

test('writer proof layers over pause and rolls back to exact pause-only bytes', () => {
  const root = fixture(); patchRuntime(root, 'apply')
  const read = () => writerManifest.targets.map(target => readFileSync(join(root, target.path)))
  const before = read()
  assert.equal(patchWriterProof(root, 'apply').changedFiles, writerManifest.targets.length)
  assert.equal(patchWriterProof(root, 'apply').changedFiles, 0)
  assert.ok(patchRuntime(root).targets.every(target => target.state === 'patched'))
  assert.throws(() => patchRuntime(root, 'revert'), /Revert the writer proof layer/)
  patchWriterProof(root, 'revert')
  assert.deepEqual(read(), before)
  patchRuntime(root, 'revert')
  assert.throws(() => patchWriterProof(root, 'apply'), /requires the reviewed request-pause patch/)
})

test('an unknown JSONL runtime refuses the writer layer before modifying any target', () => {
  const root = fixture(); patchRuntime(root, 'apply')
  const unknown = join(root, writerManifest.targets.find(item => item.path.includes('persistence-jsonl')).path)
  writeFileSync(unknown, readFileSync(unknown, 'utf8') + '\nUNKNOWN_LOCAL_PROVIDER\n')
  const before = contents(root)
  assert.throws(() => patchWriterProof(root, 'apply'), /Unknown runtime fingerprint/)
  assert.deepEqual(contents(root), before)
})

test('a partially applied writer provider must be reverted before the pause base', () => {
  const root = fixture(); patchRuntime(root, 'apply'); patchWriterProof(root, 'apply')
  const file = join(root, writerManifest.targets.find(item => item.path.includes('persistence-jsonl')).path)
  const partial = readFileSync(file)
  patchWriterProof(root, 'revert'); writeFileSync(file, partial)
  assert.throws(() => patchRuntime(root, 'revert'), /Revert the writer proof layer/)
  assert.equal(patchWriterProof(root, 'revert').changedFiles, 1)
  assert.equal(patchRuntime(root, 'revert').changedFiles, manifest.targets.length)
})

test('Knowledge tool scope patch applies idempotently, reverts exactly, and rejects unknown bytes', () => {
  const root = fixture()
  const targets = patchKnowledgeToolScope().targets.map(target => target.path)
  const paths = targets.flatMap(target => [target, join(dirname(target), '../package.json')])
  for (const path of paths) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(join(runtimeRoot, path), file)
  }
  patchKnowledgeToolScope(root, 'revert')
  const contents = () => targets.map(path => readFileSync(join(root, path)))
  const originals = contents()
  assert.equal(patchKnowledgeToolScope(root, 'apply').changedFiles, targets.length)
  assert.equal(patchKnowledgeToolScope(root, 'apply').changedFiles, 0)
  assert.equal(patchKnowledgeToolScope(root, 'revert').changedFiles, targets.length)
  assert.deepEqual(contents(), originals)
  const unknown = Buffer.concat([originals.at(-1), Buffer.from('\nUNKNOWN_LOCAL_CHANGE\n')])
  writeFileSync(join(root, targets.at(-1)), unknown)
  assert.throws(() => patchKnowledgeToolScope(root, 'apply'), /Unknown runtime fingerprint/)
  assert.deepEqual(contents(), [originals[0], unknown])
})
