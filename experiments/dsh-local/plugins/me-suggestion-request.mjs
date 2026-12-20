/** Explicit user request shared by the tool and archive boundaries. */
export function isMeSuggestionRequest(content) {
  if (!Array.isArray(content) || content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) return false
  return /^(?:记忆建议|Me\s*建议|Me suggestion)\s*[:：]\s*\S/iu.test(content.map(block => block.text).join('\n').trim())
}
