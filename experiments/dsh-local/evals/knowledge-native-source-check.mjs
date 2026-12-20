import { join, relative, resolve } from 'node:path'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { knowledgeSourceScopes, selectKnowledgeSource } from '../plugins/memory-tools/src/knowledge-source-scope.ts'

const prefix = '@source '

export function withNativeSourceCheck(options, files) {
  if (!options.tools?.some(tool => tool.name === 'knowledge_search')) return options
  return markAgentLoopRequest({ ...options, tools: options.tools.map(tool => tool.name === 'knowledge_search' ? { ...tool,
    description: tool.description + '\nOptional second search: after reading the first result, use a direct source check if the document and a precise literal are identifiable. '
      + 'Set mode="keyword", omit required_terms and cross_language, and set query to "@source filename | literal text". '
      + 'This uses one search slot. Choose a distinctive heading, identifier or phrase. The check searches that file and returns short numbered original-text windows. '
      + 'Cite these windows using the exact filename and line numbers. The allowed source filenames are: ' + files.join(', '),
  } : tool) })
}

export function nativeSourceArgs(args, question, files) {
  if (!args.query.startsWith(prefix)) return undefined
  const parsed = /^@source ([^|]+) \| ([^\r\n|]{2,75})$/u.exec(args.query)
  if (!parsed || args.mode !== 'keyword' || args.required_terms !== undefined || args.cross_language) return null
  const [, file, literal] = parsed
  if (!files.includes(file) || !literal.trim()) return null
  const scope = selectKnowledgeSource(knowledgeSourceScopes(question), args.source_product, args.source_release)
  if (scope === null || scope && !file.startsWith(`${scope.product}-${scope.release}-`)) return null
  return { file, literal }
}

export async function nativeSourceWindows(ctx, workspace, source, exec) {
  // These are the actual DSH leaf tools, invoked only on a name selected from the frozen corpus.
  const grep = ctx.tools.get('grep', exec.agent), read = ctx.tools.get('read', exec.agent)
  if (!grep || !read) throw new Error('The frozen evaluation session must have DSH grep and read installed')
  const path = join(workspace, source.file)
  const inner = { ...exec, signal: AbortSignal.any([exec.signal, AbortSignal.timeout(5000)]) }
  const literal = source.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const { matches } = await grep.execute({ path, pattern: '(?i)' + literal }, inner)
  const windows = []
  for (const hit of matches) {
    if (windows.length === 3) break
    if (relative(workspace, resolve(workspace, hit.path)) !== source.file) continue
    if (windows.some(window => hit.lineNumber <= window.end_line)) continue
    const body = await read.execute({ file_path: path, offset: Math.max(1, hit.lineNumber - 2), limit: 25 }, inner)
    if (relative(workspace, resolve(workspace, body.path)) !== source.file || !body.lines.length) continue
    if (!body.lines.some(line => line.number === hit.lineNumber && line.text === hit.line)) continue
    windows.push({ filename: source.file, start_line: body.lines[0].number, end_line: body.lines.at(-1).number,
      text: body.lines.map(line => line.text).join('\n') })
  }
  return windows
}
