import { joinContextSections } from '@deepseek-ai/dsh-system-prompt'
import { historyExitFixture } from './history-exit-fixture.mjs'

/** Render through the published native formatter; this does not attach to a real Agent. */
export function snapshotMessage(text = 'SYNTHETIC_SNAPSHOT_PRIVATE: current project context') {
  const sections = [{ name: 'working-directory:current', text },
    { name: 'fixture:plugin-context', text: 'SYNTHETIC_PLUGIN_PRIVATE: project-specific material' }]
  return { source: { kind: 'runtime-context', form: 'snapshot', sections }, text: joinContextSections(sections) }
}

export async function segmentFixture({ crossToolPair = false, runtimeMessages, ...options } = {}) {
  const messages = runtimeMessages ?? [snapshotMessage()]
  const f = await historyExitFixture({ ...options, runtimeMessages: messages.map(message => ({ ...message,
    ...(crossToolPair ? { position: 'between-tool-call-and-result' } : {}) })) })
  f.input.selection_mode = 'preserve_injections'
  return f
}
