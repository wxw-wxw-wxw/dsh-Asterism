// Keep a valid UUID for the native transport, while marking an input that must never fall back.
export const promptLibraryPrefix = '6d656d68-7562'
// An explicitly supplied UUID and DSH's session-<uuid> are distinct identities.
export const isLibrarySessionId = id => typeof id === 'string'
  && /^(?:session-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
export const knowledgePromptPrefix = '6b6e6f77-6c67'
export const knowledgeReferenceLabel = 'Knowledge 两阶段回查 · 目录关键词：'
const promptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const isPromptLibraryId = id => typeof id === 'string'
  && id.startsWith(promptLibraryPrefix) && promptIdPattern.test(id)
export const isKnowledgePromptId = id => typeof id === 'string'
  && id.startsWith(knowledgePromptPrefix) && promptIdPattern.test(id)

/** The browser sends the keyword in a separate user text block. A normal draft is one block. */
export function knowledgeReferenceSelection(content) {
  if (content?.length !== 2 || content[0]?.type !== 'text' || content[1]?.type !== 'text'
    || typeof content[1].text !== 'string' || !content[1].text.startsWith(knowledgeReferenceLabel)) return undefined
  const query = content[1].text.slice(knowledgeReferenceLabel.length).trim()
  return { query: query && !/[\r\n]/.test(query) && Array.from(query).length <= 200 ? query : null }
}
