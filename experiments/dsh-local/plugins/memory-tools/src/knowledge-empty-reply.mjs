import { knowledgeBackgroundNote } from './knowledge-answer-policy.mjs'

export const emptyReplyCue = 'Both searches returned zero passages. Briefly state that the retrieved documents cannot establish the requested answer. '
  + knowledgeBackgroundNote

export function isNormalEmptyKnowledgeResult(result) {
  return result?.status === 'empty' && result.truncated === false
    && Array.isArray(result.data?.matches) && result.data.matches.length === 0
    && result.data.retrieval?.mode === 'empty'
    && (result.data.source_scope === undefined || result.data.source_scope?.status === 'present')
}
