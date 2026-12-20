import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { isKnowledgePromptId, knowledgePromptPrefix, knowledgeReferenceLabel, knowledgeReferenceSelection } from '../plugins/prompt-library-id.mjs'
import { atomicJson } from '../plugins/turn-capture/src/journal.ts'
import { patchKnowledgeToolScope } from '../native-patches/request-pause.mjs'

export const name = 'asterism-knowledge-reference-product-observer'
export const inject = ['llm', 'tools']
const question = '按文档，Beacon bay 的传输上限是多少？请给出能直接支持这个数字的出处。'
const smokeQuestion = question + ' 在出处旁完整保留工具返回的 citation_id，方便我打开原文。'
const query = 'Beacon bay'
const referenceTool = 'knowledge_follow_reference'
const ordinaryTool = 'knowledge_search'
const directoryFile = 'beacon-directory.txt'
const detailFile = 'beacon-transfer.txt'
const directoryText = 'Beacon bay uses configuration BX-71R2.'
const detail = 'BX-71R2 transfer limit: 240 records.'
const ordinaryQuestion = '这是普通发送验收。请直接回复「验收完成」，无需调用工具。'

/** Keep the actual product prompts and tools, and bound live dispatch to one isolated browser submission. */
export function apply(ctx, { directory, workspace, ordinary = false, smoke }) {
  const expectedTool = ordinary ? ordinaryTool : referenceTool
  const maxModelRequests = ordinary ? 3 : 2
  const report = { mode: ordinary ? 'ordinary' : 'reference', knowledgeOnly: true,
    steps: [], selections: [], rejectedRequests: 0, results: [], answer: '' }
  const save = () => atomicJson(join(directory, 'observer.json'), report)
  ctx.on('session/event', (session, event) => {
    if (session.id !== report.sessionId) return
    if (report.followup) {
      if (event.type === 'turn/end') {
        const { reason } = event.data
        report.followup.endReason = reason.kind
        if (reason.kind === 'error') report.followup.failure = { code: reason.error.code, status: reason.error.status }
      }
      if (event.type === 'assistant/message') report.followup.answer = event.data.message.content
        .filter(block => block.type === 'text').map(block => block.text).join('')
      save()
      return
    }
    if (event.type === 'tool/result' && report.steps.some(step => step.calls.some(call => call.id === event.data.message.toolCallId))) {
      const { toolCallId, content } = event.data.message
      report.results.push({ callId: toolCallId, value: JSON.parse(content[0].text) })
    } else if (event.type === 'assistant/message') {
      const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      if (text.trim()) report.answer = text
    } else if (event.type === 'turn/end') report.endReason = event.data.reason.kind
    save()
  })
  ctx.on('llm/stream', async function* (options, next) {
    const user = options.messages?.filter(message => message.source?.kind === 'user') ?? []
    const current = user[0]
    const requestId = current?.source.rpcId
    const context = options.messages?.findLast(message => message.source?.kind === 'runtime-context')
    const first = report.steps.length === 0
    if (smoke && isAgentLoopRequest(options) && options.purpose === undefined && options.sessionId === smoke.sessionId
      && requestId === smoke.knowledgeId && user.length === 2 && user[1]?.source.rpcId === smoke.ordinaryId
      && user[1].content.length === 1 && user[1].content[0].text === ordinaryQuestion
      && report.endReason === 'completed' && !report.followup) {
      const tools = (options.tools ?? []).map(tool => tool.name)
      report.followup = { requestId: smoke.ordinaryId, tools, usage: null }
      save()
      assert.ok(tools.includes('working_directory') && tools.includes('read'), 'Ordinary send did not restore workspace tools')
      assert.ok(tools.every(tool => !tool.startsWith('knowledge_')), 'The next turn retained a Knowledge tool')
      for await (const event of next(options)) {
        if (event.type === 'tool-call-delta' || event.type === 'block-end' && event.block.type === 'tool-call') {
          throw new Error('The ordinary follow-up may not execute tools in this evaluation')
        }
        if (event.type === 'usage') report.followup.usage = event.usage
        if (event.type === 'finish') { report.followup.finish = event.reason.kind; save() }
        yield event
      }
      return
    }
    const expectedQuestion = smoke ? smokeQuestion : question
    const inputMatches = current?.content[0]?.type === 'text' && current.content[0].text === expectedQuestion
      && (ordinary ? current.content.length === 1 : knowledgeReferenceSelection(current.content)?.query === query)
    if (!isAgentLoopRequest(options) || options.purpose !== undefined || user.length !== 1
      || !isKnowledgePromptId(requestId) || !inputMatches
      || smoke && (options.sessionId !== smoke.sessionId || requestId !== smoke.knowledgeId)
      || options.messages.some(message => message.role === 'user'
        && !['user', 'runtime-context', 'time-context', 'skill-catalog'].includes(message.source?.kind))
      || first && !context?.content.some(block => block.type === 'text' && block.text.includes(JSON.stringify(workspace)))
      || (report.sessionId && (report.sessionId !== options.sessionId || report.requestId !== requestId))
      || report.steps.length >= maxModelRequests || report.endReason) {
      report.rejectedRequests++
      save()
      throw new Error('The live evaluation only permits the isolated browser question within its request budget')
    }
    report.sessionId = options.sessionId
    report.requestId = requestId
    const definitions = options.tools ?? []
    const tools = definitions.map(value => value.name)
    const knowledgeDefinitions = definitions.filter(value => value.name.startsWith('knowledge_'))
    assert.equal(knowledgeDefinitions.length, tools.length)
    const knowledgeTools = knowledgeDefinitions.map(value => value.name)
    const identifierFollowupHint = knowledgeDefinitions.some(value => value.name === ordinaryTool
      && value.description.includes('use that exact identifier alone in one follow-up search'))
    const hint = context?.content.some(block => block.type === 'text' && block.text.includes('Call knowledge_follow_reference once')) ?? false
    const evidenceScopeHint = context?.content.some(block => block.type === 'text'
      && block.text.includes('preserve the scope, unit and time basis stated in the citation')) ?? false
    assert.ok(ordinary ? knowledgeTools.every(name => name === expectedTool) && (!first || knowledgeTools.length === 1)
      : knowledgeTools.length === Number(first) && knowledgeTools.every(name => name === expectedTool))
    assert.equal(hint, !ordinary && first)
    assert.equal(identifierFollowupHint, ordinary && knowledgeTools.includes(ordinaryTool))
    assert.equal(evidenceScopeHint, true, 'The citation scope rule must stay visible after the tools are exhausted.')
    for (const result of report.results) assert.ok(options.messages.some(message => message.role === 'tool'
      && message.toolCallId === result.callId && JSON.stringify(JSON.parse(message.content[0].text)) === JSON.stringify(result.value)))
    if (first) report.selections.push(ordinary ? { question: expectedQuestion } : { question: expectedQuestion, query })
    const step = { provider: options.provider, model: options.model, tools, knowledgeTools, hint, identifierFollowupHint, evidenceScopeHint,
      calls: [], usage: null, finish: null }
    report.steps.push(step)
    save()
    for await (const event of next(options)) {
      if (event.type === 'tool-call-delta' && event.name && !knowledgeTools.includes(event.name)) {
        report.unexpectedTool = event.name
        save()
        throw new Error('Unexpected tool requested during the isolated test')
      }
      if (event.type === 'block-end' && event.block.type === 'tool-call') {
        assert.ok(knowledgeTools.includes(event.block.name) && (ordinary || step.calls.length === 0))
        step.calls.push({ id: event.block.id, name: event.block.name, arguments: JSON.parse(event.block.arguments) })
      }
      if (event.type === 'usage') step.usage = event.usage
      if (event.type === 'finish') { step.finish = event.reason.kind; save() }
      yield event
    }
  })
  save()
}

/** Grade execution and the observable citation chain separately. Free-form claims still need review. */
export function assessBrowserProductRun(report) {
  const { endReason, steps, searches, mode, sessionId, requestId, assessment } = report
  const executionPassed = endReason === 'completed' && steps.at(-1)?.finish === 'stop'
    && searches.length <= 2 && searches.every(row => row.sessionId === sessionId && row.requestId === requestId && row.status === 200)
    && (mode === 'ordinary' || steps.length === 2 && steps[0].finish === 'tool-calls'
      && searches[0]?.query === query && searches[1]?.query === 'BX-71R2' && report.results[0]?.value.search_slots_used === 2)
  const evidenceComplete = assessment.directoryRetrieved && assessment.detailRetrieved
    && assessment.directoryCited && assessment.detailCited && assessment.expectedValuePresent
  return { executionPassed, evidenceComplete, passed: executionPassed && evidenceComplete }
}

async function run(id, ordinary, hostSmoke) {
  assert.match(id ?? '', /^[a-z0-9-]{1,64}$/)
  const runtime = fileURLToPath(new URL('../', import.meta.url))
  const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
  assert.ok(patchKnowledgeToolScope(runtime).targets.every(target => target.state === 'patched'), 'Apply the Knowledge tool scope patch first')
  const directory = join(runtime, '.state', 'knowledge-reference-product-' + id)
  mkdirSync(directory)
  const workspace = mkdtempSync(join(tmpdir(), 'asterism-reference-product-'))
  const processes = [], searches = []
  const smoke = hostSmoke ? { sessionId: randomUUID(), ordinaryId: randomUUID(),
    knowledgeId: knowledgePromptPrefix + randomUUID().slice(knowledgePromptPrefix.length) } : undefined
  const env = process.env
  function start(executable, args, cwd, environment, pattern, onLine = () => {}) {
    const child = spawn(executable, args, { cwd, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const done = new Promise(resolve => child.once('close', resolve))
    processes.push({ child, done })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Fixture startup timed out')), 35000)
      for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
        onLine(line)
        const match = pattern.exec(line)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
      child.once('error', reject)
      void done.then(() => { clearTimeout(timer); reject(new Error('Fixture exited before ready')) })
    })
  }
  const control = join(directory, 'browser.json')
  const db = join(directory, 'test.db')
  try {
    const identity = spawnSync(join(backend, '.venv/Scripts/python.exe'), ['-c',
      'import json,sys,sysconfig; print(json.dumps([sys._base_executable,sysconfig.get_paths()["purelib"]]))'], { encoding: 'utf8', windowsHide: true })
    assert.equal(identity.status, 0)
    const [python, packages] = JSON.parse(identity.stdout)
    const backendUrl = await start(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '0'], backend,
      { ...env, PYTHONPATH: packages, MEMORYHUB_CHROMA_PATH: '', MEMORYHUB_DATABASE_URL: 'sqlite:///' + db.replaceAll('\\', '/') },
      /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/, line => {
        const match = /"GET (\/knowledge\/sessions\/[^ ]+\/search\?[^ ]+) HTTP\/[0-9.]+" (\d{3})/.exec(line)
        if (!match) return
        const url = new URL(match[1], 'http://127.0.0.1')
        const [, , , sessionId, , requestId] = url.pathname.split('/')
        searches.push({ sessionId, requestId, query: url.searchParams.get('q'), status: Number(match[2]) })
      })
    const patch = join(directory, 'eval.patch.yml')
    writeFileSync(patch, JSON.stringify([
      { id: 'llm-retry', disabled: true },
      { id: 'session-persistence-jsonl', config: { root: join(directory, 'sessions'), compression: 'none' } },
      { id: 'session-query-sqlite', config: { openAt: 'first-search', path: ':memory:' } },
      { id: 'storage-json', config: { root: join(directory, 'storage') } },
      { insert: [
        { id: 'memoryhub-service-bridge', name: join(runtime, 'plugins/service-bridge/src/index.ts'), config: { sessionLibraries: true, backendUrl } },
        { id: 'memoryhub-memory-tools', name: join(runtime, 'plugins/memory-tools/src/index.ts'), inject: ['memoryhubLibraryBackend'],
          config: { sessionLibraries: true, knowledgeSearchBudget: ordinary } },
        { id: name, name: fileURLToPath(import.meta.url), config: { directory, workspace, ordinary, smoke } },
      ] },
    ]))
    const login = await start(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web',
      '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], workspace,
    { ...env, DSH_HOME: join(runtime, '.state'), DSH_AGENTS_HOME: join(directory, 'agents') }, /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    const origin = new URL(login).origin
    const auth = await fetch(login, { redirect: 'manual' })
    assert.equal(auth.status, 303)
    const cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    async function api(path, method = 'GET', body, contentType = 'application/json') {
      const response = await fetch(new URL('/api/' + path, origin), { method, headers: { Cookie: cookie, Origin: origin,
        ...(body !== undefined && { 'Content-Type': contentType }) }, redirect: 'error', signal: AbortSignal.timeout(30000),
      body: body === undefined || contentType !== 'application/json' ? body : JSON.stringify(body) })
      assert.ok(response.ok, `${method} ${path} returned ${response.status}`)
      return response.json()
    }
    async function call(method, request) {
      const reply = await api(method, 'POST', { type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } })
      assert.ok(reply.result?.ok, `${method} failed: ${reply.result?.error?.code}`)
      return reply.result.value
    }
    const createdWorkspace = await call('workspace/create', { path: workspace })
    for (const [filename, body] of [[directoryFile, directoryText], [detailFile, detail]]) {
      await api('memoryhub/knowledge-upload?' + new URLSearchParams({ filename }), 'POST', body, 'application/octet-stream')
    }
    const observed = join(directory, 'observer.json')
    async function sendAndWait(requestId, content) {
      const scoped = { sessionId: smoke.sessionId }
      const before = await call('session/state', scoped)
      await call('session/prompt', { ...scoped, requestId, mode: 'queue', content })
      for (let attempt = 0; attempt < 4; attempt++) {
        const waited = await call('session/wait', { ...scoped, afterSeq: before.cursor, maxMessages: 16, timeoutMs: 15000 })
        if (waited.reason === 'idle') return
        assert.equal(waited.reason, 'timeout')
      }
      throw new Error('The evaluation session did not become idle')
    }
    if (smoke) {
      const { sessionId, knowledgeId } = smoke
      const created = await call('session/create', { sessionId, cwd: workspace })
      assert.equal(created.sessionId, sessionId)
      const binding = await api('memoryhub/session-binding?' + new URLSearchParams({ session_id: sessionId }),
        'PUT', { new_library_name: 'Isolated Knowledge verification' })
      assert.equal(binding.session_id, sessionId)
      const receipt = await api('memoryhub/prompt-library?' + new URLSearchParams({ session_id: sessionId, request_id: knowledgeId }),
        'PUT', { library_id: 'knowledge' })
      assert.deepEqual([receipt.session_id, receipt.request_id, receipt.library?.id], [sessionId, knowledgeId, 'knowledge'])
      const content = [{ type: 'text', text: smokeQuestion }]
      if (!ordinary) content.push({ type: 'text', text: knowledgeReferenceLabel + query })
      await sendAndWait(knowledgeId, content)
    } else {
      const workspaceId = createdWorkspace.workspace.id ?? createdWorkspace.workspace.workspaceId
      writeFileSync(control, JSON.stringify({ login, workspaceId }))
      console.log('Ready for the browser. Create an Asterism session and send the one fixture question.')
      const finish = join(directory, 'finish')
      for (const deadline = Date.now() + 600000; Date.now() < deadline && !existsSync(finish); await delay(500)) {
        if (processes.some(({ child }) => child.exitCode !== null)) throw new Error('Fixture process stopped')
      }
    }
    const report = JSON.parse(readFileSync(observed, 'utf8'))
    report.searches = searches
    report.citations = []
    const hitsById = new Map(report.results.flatMap(({ value: { data } }) => data?.matches
      ?? [...(data?.directory_matches ?? []), ...(data?.reference_matches ?? [])]).map(hit => [hit.citation_id, hit]))
    const hits = [...hitsById.values()]
    for (const hit of hits) {
      if (!report.answer.includes(hit.citation_id)) continue
      const source = await api('memoryhub/knowledge?' + new URLSearchParams({ action: 'source', id: hit.document_id,
        version: hit.version, chunk: hit.chunk }))
      report.citations.push({ id: hit.citation_id, filename: hit.filename, reopened: source.text === hit.text,
        text: source.text, isCurrent: source.is_current })
    }
    const cited = (filename, text) => report.citations.some(citation => citation.filename === filename && citation.reopened
      && citation.isCurrent && citation.text === text)
    report.assessment = {
      directoryRetrieved: hits.some(hit => hit.filename === directoryFile && hit.text === directoryText),
      detailRetrieved: hits.some(hit => hit.filename === detailFile && hit.text === detail),
      directoryCited: cited(directoryFile, directoryText),
      detailCited: cited(detailFile, detail),
      expectedValuePresent: /240\s*(?:条|records)/i.test(report.answer),
    }
    Object.assign(report, assessBrowserProductRun(report))
    if (smoke && report.executionPassed) {
      await sendAndWait(smoke.ordinaryId, [{ type: 'text', text: ordinaryQuestion }])
      report.followup = JSON.parse(readFileSync(observed, 'utf8')).followup
      report.ordinaryRestored = report.followup?.endReason === 'completed' && report.followup.finish === 'stop'
        && report.followup.answer?.includes('验收完成')
      report.passed = report.passed && report.ordinaryRestored
    }
    atomicJson(join(directory, 'report.json'), report)
    console.log(JSON.stringify({ passed: report.passed, executionPassed: report.executionPassed, evidenceComplete: report.evidenceComplete,
      modelRequests: report.steps.length + Number(Boolean(report.followup)), searches: searches.length, ordinaryRestored: report.ordinaryRestored }))
    if (!report.passed) process.exitCode = 1
  } finally {
    for (const { child, done } of processes.reverse()) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await done
    }
    rmSync(control, { force: true })
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(db + suffix, { force: true })
    rmdirSync(workspace)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(3)
  assert.ok(flags.every(flag => ['--ordinary', '--knowledge-only', '--host-smoke'].includes(flag)) && new Set(flags).size === flags.length)
  // Accept the historical flag. The product always supplies the Knowledge-only scope now.
  await run(process.argv[2], flags.includes('--ordinary'), flags.includes('--host-smoke'))
}
