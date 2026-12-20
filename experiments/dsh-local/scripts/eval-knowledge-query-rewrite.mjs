import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mixedEvidenceSelection, pairedEvidenceSelection } from '../evals/knowledge-vector-evidence.mjs'
import { conflictEvidenceSelection, conflictRewriteSelection, conflictToolSelection, conflictTop2Selection,
  keywordCoverageSelection, liveKeywordCoverageSelection } from '../evals/knowledge-conflict-evidence.mjs'

const runId = process.argv[2]
if (!/^[a-zA-Z0-9-]{1,64}$/.test(runId ?? '')) throw new Error('Supply a new run ID for the live evaluation')
const expanded = process.argv[3] === '--expanded'
const crossLanguage = process.argv[3] === '--cross-language'
const vectorEvidence = process.argv[3] === '--vector-evidence'
const pairedEvidence = process.argv[3] === '--vector-paired-evidence'
const mixedEvidence = process.argv[3] === '--vector-mixed-evidence'
const conflictEvidence = process.argv[3] === '--conflict-evidence'
const conflictTopK = process.argv[3] === '--conflict-top2' ? 2 : 1
const conflictTool = process.argv[3] === '--conflict-tool' || conflictTopK === 2
const conflictRewrite = process.argv[3] === '--conflict-rewrite'
const keywordCoverage = process.argv[3] === '--keyword-coverage'
const budgetSynthesis = /^--live-knowledge-budget-synthesis-(on|off|auto|replay)$/.exec(process.argv[3] ?? '')?.[1]
const budgetHoldout = /^--live-knowledge-budget-holdout-(on|off)$/.exec(process.argv[3] ?? '')?.[1]
const queryHintArm = /^--live-knowledge-budget-query-hint-(on|off)$/.exec(process.argv[3] ?? '')?.[1]
const followupMode = /^--live-knowledge-budget-(followup|linked)-(on|off)$/.exec(process.argv[3] ?? '')
const followupArm = followupMode?.[2]
const identifierMode = /^--live-knowledge-budget-identifier-(on|off|reserve|mixed-control|mixed-reserve)$/.exec(process.argv[3] ?? '')?.[1]
const selectedReferenceLookup = process.argv[3] === '--live-knowledge-budget-reference-selected'
const followReferenceLookup = selectedReferenceLookup || process.argv[3] === '--live-knowledge-budget-reference-lookup'
const dependencyPrototype = followReferenceLookup || process.argv[3] === '--live-knowledge-budget-dependency-prototype'
const dependencyPrototypeCase = dependencyPrototype ? process.argv[4] : undefined
const reserveIdentifierSearch = identifierMode === 'reserve' || identifierMode === 'mixed-reserve'
const mixedIdentifierFixture = dependencyPrototype || (identifierMode?.startsWith('mixed-') ?? false)
const identifierArm = dependencyPrototype ? 'on' : identifierMode && (identifierMode === 'off' ? 'off' : 'on')
const liveBudget = process.argv[3] === '--live-knowledge-budget'
  || Boolean(budgetSynthesis || budgetHoldout || queryHintArm || followupMode || identifierMode || dependencyPrototype)
const publicKeywordMode = /^--public-keyword-(auto-|finalize-)?(off|on)$/.exec(process.argv[3] ?? '')
const publicKeyword = publicKeywordMode?.[2]
const publicKeywordAuto = Boolean(publicKeywordMode?.[1])
const publicKeywordFinalize = publicKeywordMode?.[1] === 'finalize-'
const publicKeywordFinalizationCase = publicKeywordFinalize ? process.argv[4] : undefined
if (publicKeywordFinalizationCase !== undefined && !['unsupported-encryption-pages', 'deferred-timing'].includes(publicKeywordFinalizationCase)) {
  throw new Error('Finalization case must be unsupported-encryption-pages or deferred-timing')
}
const sqliteCombined = process.argv[3] === '--keyword-sqlite-combined'
const sqliteConcurrent = process.argv[3] === '--keyword-sqlite-concurrent' || sqliteCombined
const sqliteScale = process.argv[3] === '--keyword-sqlite-scale' || sqliteConcurrent
const liveKeywordCoverage = process.argv[3] === '--keyword-coverage-live' || sqliteScale
const directSelection = conflictEvidence ? conflictEvidenceSelection
  : mixedEvidence ? mixedEvidenceSelection : pairedEvidence ? pairedEvidenceSelection : undefined
const vectorTool = process.argv[3] === '--vector-tool'
const autonomousVector = process.argv[3] === '--vector-auto'
const liveVector = autonomousVector || process.argv[3] === '--vector-live'
const requiresVector = liveVector || conflictTool
const priorRun = !sqliteScale && (vectorEvidence || directSelection || vectorTool || requiresVector || conflictRewrite || keywordCoverage || liveKeywordCoverage) && process.argv[4]
if (process.argv.length > (priorRun || publicKeywordFinalize || dependencyPrototype ? 5 : expanded || crossLanguage || vectorEvidence || directSelection || vectorTool || requiresVector || conflictRewrite || keywordCoverage || liveKeywordCoverage || publicKeyword || liveBudget ? 4 : 3)) {
  throw new Error('Use --expanded, --cross-language, --vector-auto, --vector-live, --vector-tool, --vector-evidence, --vector-paired-evidence, --vector-mixed-evidence, --conflict-evidence, --conflict-tool, --conflict-top2, --conflict-rewrite, --keyword-coverage, --keyword-coverage-live, --keyword-sqlite-scale, --keyword-sqlite-concurrent, --keyword-sqlite-combined, --public-keyword-[auto-]off/on, --public-keyword-finalize-off/on [case], --live-knowledge-budget, --live-knowledge-budget-synthesis-on/off/auto/replay, --live-knowledge-budget-holdout-on/off, --live-knowledge-budget-query-hint-on/off, --live-knowledge-budget-(followup|linked)-(on|off), --live-knowledge-budget-identifier-(on|off|reserve|mixed-control|mixed-reserve), or --live-knowledge-budget-(dependency-prototype|reference-lookup|reference-selected) [case]')
}
const root = fileURLToPath(new URL('../', import.meta.url))
const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
const directory = join(root, '.state', `knowledge-rewrite-${runId}`)
let completedEvidenceCase, completedDirectCases, completedToolArms
if (priorRun) {
  const priorIds = priorRun.split(',')
  if (priorIds.some(id => !/^[a-zA-Z0-9-]{1,64}$/.test(id))) throw new Error('Invalid previous run ID')
  const reports = priorIds.map(id => JSON.parse(readFileSync(join(root, '.state', `knowledge-rewrite-${id}`, 'report.json'), 'utf8')))
  if (reports.some(report => report.state !== 'failed' || !report.evidence)) throw new Error('Expected an interrupted run')
  const [previous] = reports
  const [caseRow] = previous.cases
  if (conflictRewrite || keywordCoverage || liveKeywordCoverage) {
    const selection = liveKeywordCoverage ? liveKeywordCoverageSelection : keywordCoverage ? keywordCoverageSelection : conflictRewriteSelection
    if (reports.some(report => report.evidence.selection !== selection
      || JSON.stringify(report.evidence) !== JSON.stringify(previous.evidence))) throw new Error('Prior rewrite reports do not match')
    completedToolArms = reports.flatMap(report => report.cases).filter(row => row.completed).map(row => ({ id: row.id, arm: row.arm }))
  } else if (conflictTool) {
    const selection = conflictTopK === 2 ? conflictTop2Selection : conflictToolSelection
    if (reports.some(report => report.evidence.selection !== selection || report.evidence.fallbackTopK !== conflictTopK
      || JSON.stringify(report.evidence) !== JSON.stringify(previous.evidence))) throw new Error('Prior conflict tool reports do not match')
    completedToolArms = reports.flatMap(report => report.cases).filter(row => row.completed).map(row => ({ id: row.id, arm: row.arm }))
  } else if (vectorTool || liveVector) {
    const expectedControl = liveVector && !autonomousVector ? 'archived_lexical' : 'lexical'
    if (reports.some(report => report.comparison?.[0] !== expectedControl || (report.queryPolicy === 'agent-selected') !== autonomousVector
      || JSON.stringify(report.evidence) !== JSON.stringify(previous.evidence))) {
      throw new Error('Prior tool reports do not match')
    }
    completedToolArms = reports.flatMap(report => report.cases).filter(row => autonomousVector
      ? row.completed || row.stopReason === 'request-cap' : row.requests.length === 2
      && row.requests[0].finish === 'tool-calls' && row.requests[1].finish === 'stop' && !row.stopReason
      && row.searches.length === 1 && row.toolProbe?.httpStatus === 200 && row.toolProbe?.lexicalMatches === 0
      && (liveVector ? row.toolProbe?.vectorStatus === 200 && row.searches[0]?.matches.length === Number(row.toolProbe?.injected === true)
        : row.toolProbe?.injected === (row.arm === 'vector_top1')))
      .map(row => ({ id: row.id, arm: row.arm }))
    if (!completedToolArms.length) throw new Error('No completed tool arms to carry forward')
  } else if (directSelection) {
    if (reports.some(report => report.evidence.selection !== directSelection
      || JSON.stringify(report.evidence) !== JSON.stringify(previous.evidence))) throw new Error('Prior direct evidence reports do not match')
    completedDirectCases = reports.flatMap(report => report.cases).filter(row => row.requests.length === 1
      && row.requests[0].finish === 'stop' && !row.stopReason && row.assessment).map(row => row.id)
  } else {
    if (reports.length !== 1 || previous.callsStarted !== 1 || previous.cases.length !== 1
      || !caseRow.assessment?.passed || caseRow.requests[0]?.finish !== 'stop') {
      throw new Error('No completed evidence case to carry forward')
    }
    completedEvidenceCase = caseRow.id
  }
}
mkdirSync(directory) // Never replay a previous paid run ID.
const processes = []
const backendSearches = []
let budgetWorkspace
function recordSearch(line) {
  const entry = /"GET (\/knowledge\/sessions\/[a-f0-9-]+\/prompts\/[a-f0-9-]+\/search\?[^ ]+) HTTP\/[0-9.]+" (\d{3})\b/.exec(line)
  if (!entry) return
  const url = new URL(entry[1], 'http://127.0.0.1')
  const [, , , sessionId, , requestId] = url.pathname.split('/')
  backendSearches.push({ sessionId, requestId, query: url.searchParams.get('q'), status: Number(entry[2]) })
}

function start(executable, args, cwd, env, pattern, onStdoutLine) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const done = new Promise(resolve => child.once('close', resolve))
  processes.push({ child, done })
  if (onStdoutLine) createInterface({ input: child.stdout }).on('line', onStdoutLine)
  return new Promise((resolve, reject) => {
    let tail = ''
    const timer = setTimeout(() => reject(new Error('Isolated process startup timed out')), 35000)
    function collect(chunk) {
      tail = (tail + chunk.toString()).slice(-10000)
      const match = pattern.exec(tail)
      if (match) { clearTimeout(timer); resolve(match[1]) }
      for (const line of chunk.toString().split(/\r?\n/)) if (line.startsWith('[knowledge-query-eval]')) console.log(line)
    }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    void done.then(() => { clearTimeout(timer); reject(new Error('Isolated process exited before readiness')) })
  })
}

try {
  const interpreter = join(backend, '.venv/Scripts/python.exe')
  const identity = spawnSync(interpreter, ['-c', 'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'],
    { encoding: 'utf8', windowsHide: true })
  if (identity.status !== 0) throw new Error('Could not locate backend Python')
  const [python, packages] = JSON.parse(identity.stdout)
  const evals = fileURLToPath(new URL('../../../evals/', import.meta.url))
  const embeddingDir = join(root, '.state/em014-b')
  const snapshot = resolve(process.env.ASTERISM_VECTOR_EVAL_SNAPSHOT ?? join(embeddingDir,
    'model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'))
  if (requiresVector && !existsSync(snapshot)) throw new Error('The local BGE snapshot is missing')
  const livePaths = requiresVector ? [evals, join(embeddingDir, 'venv/Lib/site-packages')] : liveKeywordCoverage ? [evals] : []
  const backendApp = requiresVector ? 'knowledge_vector_live:app' : liveKeywordCoverage ? 'knowledge_keyword_live:app' : 'app.main:app'
  const backendUrl = await start(python, ['-m', 'uvicorn', backendApp,
    '--host', '127.0.0.1', '--port', '0'], backend,
    { ...process.env, PYTHONPATH: [packages, ...livePaths].join(delimiter), MEMORYHUB_CHROMA_PATH: '',
      ...((publicKeyword || liveBudget) && {
        MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH: publicKeyword === 'on' || budgetSynthesis === 'replay' || budgetHoldout === 'on' ? '1' : '0',
      }),
      ...(liveKeywordCoverage && { ASTERISM_KEYWORD_EVAL_DIRECTORY: directory, ASTERISM_KEYWORD_EVAL_SQLITE: sqliteScale ? '1' : '0',
        ASTERISM_KEYWORD_EVAL_COMBINED: sqliteCombined ? '1' : '0' }),
      ...(requiresVector && { ASTERISM_VECTOR_EVAL_DIRECTORY: directory, ASTERISM_VECTOR_EVAL_SNAPSHOT: snapshot,
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' }),
      MEMORYHUB_DATABASE_URL: 'sqlite:///' + join(directory, 'evaluation.db').replaceAll('\\', '/') },
    /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/, followReferenceLookup ? recordSearch : undefined)
  const patch = join(directory, 'eval.patch.yml')
  const budgetEval = liveBudget ? await import('../evals/knowledge-budget-live.mjs') : undefined
  if (budgetEval) budgetWorkspace = mkdtempSync(join(tmpdir(), 'asterism-knowledge-budget-'))
  const budget = budgetEval?.budgetFixture(directory, budgetWorkspace, budgetSynthesis, budgetHoldout,
    { queryHintArm, followupArm, identifierArm, reserveIdentifierSearch, mixedIdentifierFixture, dependencyPrototype,
      dependencyPrototypeCase, followReferenceLookup, selectedReferenceLookup, linked: followupMode?.[1] === 'linked' })
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-retry', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
    { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
    { id: 'storage-json', config: { root: join(directory, 'storage') } },
    { insert: budget ? [
      { id: 'memoryhub-service-bridge', name: join(root, 'plugins/service-bridge/src/index.ts'),
        config: { sessionLibraries: true, backendUrl } },
      dependencyPrototype
        ? { id: 'asterism-knowledge-dependent-search-prototype', name: join(root, 'evals/knowledge-dependent-search.mjs'),
          config: { followReferenceLookup } }
        : { id: 'memoryhub-memory-tools', name: join(root, 'plugins/memory-tools/src/index.ts'),
          inject: ['memoryhubLibraryBackend'], config: { sessionLibraries: true, knowledgeSearchBudget: budget.budgetEnabled } },
      { id: 'asterism-knowledge-budget-live', name: join(root, 'evals/knowledge-budget-live.mjs'), config: budget },
    ] : [{ id: 'memoryhub-knowledge-query-rewrite-eval', name: join(root, 'evals/knowledge-query-rewrite.ts'),
      config: { directory, backendUrl, expanded, crossLanguage, vectorEvidence, completedEvidenceCase,
        pairedEvidence, mixedEvidence, conflictEvidence, conflictTool, conflictTopK, conflictRewrite,
        keywordCoverage, liveKeywordCoverage, sqliteScale, sqliteConcurrent, sqliteCombined, completedDirectCases,
        publicKeyword, publicKeywordAuto, publicKeywordFinalize, publicKeywordFinalizationCase,
        vectorTool, liveVector, autonomousVector, completedToolArms } }] },
  ]))
  const host = await start(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web', '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open'], budgetWorkspace ?? directory,
    { ...process.env, DSH_HOME: join(root, '.state'), DSH_AGENTS_HOME: join(root, '.state/agents') },
    budget ? /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/ : /dsh web: (http:\/\/127\.0\.0\.1:\d+)/)
  if (budget) {
    const report = await budgetEval.verifyBudgetThroughHost(host, budget)
    console.log(JSON.stringify({ path: join(directory, 'report.json'), calls: report.callsStarted, passed: report.passed }))
    if (!report.passed) process.exitCode = 1
  } else {
    writeFileSync(join(directory, 'execute.json'), '{}', { flag: 'wx' })
    const path = join(directory, 'report.json')
    const waitMs = sqliteScale ? 420000 : autonomousVector ? 520000 : expanded || vectorTool || requiresVector || directSelection || conflictRewrite ? 340000 : 210000
    for (const deadline = Date.now() + waitMs; Date.now() < deadline; await delay(250)) {
      if (processes.some(({ child }) => child.exitCode !== null)) throw new Error('An evaluation process exited')
      if (!existsSync(path)) continue
      const report = JSON.parse(readFileSync(path, 'utf8'))
      if (report.state === 'running') continue
      console.log(JSON.stringify({ path, state: report.state, calls: report.callsStarted, route: report.route, failure: report.failure }))
      if (report.state !== 'complete') process.exitCode = 1
      break
    }
    if (!existsSync(path) || JSON.parse(readFileSync(path, 'utf8')).state === 'running') throw new Error('Evaluation timed out')
  }
} finally {
  for (const { child, done } of processes.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await done
  }
  if (sqliteScale || publicKeyword || liveBudget) {
    for (const file of ['evaluation.db', 'evaluation.db-wal', 'evaluation.db-shm', 'evaluation.db-journal']) {
      rmSync(join(directory, file), { force: true })
    }
  }
  if (budgetWorkspace) rmdirSync(budgetWorkspace)
  if (followReferenceLookup) writeFileSync(join(directory, 'backend-searches.json'), JSON.stringify(backendSearches))
}
