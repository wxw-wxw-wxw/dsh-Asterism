import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolActivationContext, type ToolDefinition, type ToolExecutor, type ToolsService } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import type { trackPromptScopes } from './prompt-scope.ts'

interface StepToolPolicy {
  admits(definition: ToolDefinition): boolean
  executor: ToolExecutor
}

const knowledgeTools = new Set(['knowledge_search', 'knowledge_follow_reference'])
const denial = 'This request only allows the document search tool selected for this turn.'
const denied = defineTool({
  name: 'asterism_knowledge_scope_denial', description: denial, parameters: {},
  output: { schema: { type: 'string' }, render: () => [] },
  execute() { throw new Error(denial) },
})

/** Keep the configured executor on ordinary steps. A document step has its own native admission. */
export function installKnowledgeToolScope(ctx: Context, scope: ReturnType<typeof trackPromptScopes>) {
  const tools = ctx.tools as ToolsService & {
    setStepToolPolicy?: (select: (step: ToolActivationContext) => StepToolPolicy | undefined) => () => void
  }
  if (!tools.setStepToolPolicy) {
    throw new Error('DSH session-library tools require the Asterism Knowledge tool scope patch. Restart using start-dsh.ps1 -SessionLibraries.')
  }

  const native = new NativeToolExecutor(ctx)
  const executor: ToolExecutor = {
    describe: definitions => native.describe(definitions),
    execute(input) {
      // Supply a non-dispatchable definition for every denied name so rejection happens before approval.
      const pipeline = new ToolExecutionPipeline(ctx, {
        get: (name, agent, toolSet) => tools.executable(name, agent, toolSet) ?? denied,
        reject: name => tools.executable(name, input.agent, input.toolSet) === undefined ? new Error(denial) : undefined,
      })
      return executeToolBatch(input, pipeline, () => 10)
    },
  }
  tools.setStepToolPolicy(({ agent }) => {
    if (!scope.hasKnowledge(agent)) return undefined
    return {
      executor,
      admits: definition => Boolean(scope.knowledgeRequest(agent)) && knowledgeTools.has(definition.name)
        && tools.get(definition.name) === definition,
    }
  })
}
