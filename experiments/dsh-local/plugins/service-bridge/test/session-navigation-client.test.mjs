import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const source = stripTypeScriptTypes(readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8'))
const navigate = vm.runInNewContext(source + '\n;isSessionNavigation', {
  require: () => ({}), module: {}, managementOnly: true,
  document: { querySelector: () => ({ getAttribute: () => 'Control+Alt+N' }) },
})

// Match the slot and row attributes from the supported desktop and web shells.
function target(selectors, shortcut = null, archived = false) {
  return {
    closest(selector) { return selector.split(', ').some(part => selectors.includes(part)) ? this : null },
    getAttribute(name) { return name === 'aria-keyshortcuts' ? shortcut : null },
    hasAttribute(name) { return name === 'aria-description' && archived },
  }
}

test('new session and workspace create dismiss the overlay without relying on a translated label', () => {
  const button = 'button:not(:disabled)'
  assert.ok(navigate(target([button, '[data-slot="sidebar.session.action"]'])))
  assert.ok(navigate(target([button, '[data-slot="sidebar"]'], 'Control+Alt+N')))
  assert.ok(!navigate(target([button, '[data-slot="sidebar"]'], 'Control+B')))
  assert.ok(!navigate(target([button, '[data-slot="sidebar"]', '[data-copy-version]'], 'Control+Alt+N')))
})

test('selecting even the active session dismisses the overlay, but row actions do not', () => {
  const session = '[data-row-key^="session:"]'
  assert.ok(navigate(target([session])))
  assert.ok(!navigate(target([session], null, true)))
  for (const control of ['input', 'button', '[role="button"]']) {
    assert.ok(!navigate(target([session, control])))
  }
  assert.ok(!navigate(target(['[data-row-key^="workspace:"]'])))
})
