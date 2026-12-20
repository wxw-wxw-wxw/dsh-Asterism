import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { parse } from 'yaml'

/** Desktop reserializes this file as YAML and appends account and UI preferences. */
export function ensureDesktopProfile(file, plugin = fileURLToPath(new URL('./index.mjs', import.meta.url))) {
  const id = 'asterism-desktop-library'
  const initial = [{ insert: [{ id, name: plugin }] }]
  try {
    writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx' })
    return
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const profile = parse(readFileSync(file, 'utf8'), { maxAliasCount: 30 })
  const rows = Array.isArray(profile) ? profile.flatMap(row => Array.isArray(row?.insert) ? row.insert : [row]) : []
  const matches = rows.filter(row => row?.id === id)
  if (matches.length !== 1 || matches[0].name !== plugin || matches[0].disabled) {
    throw new Error('The existing profile has a missing, disabled or changed Asterism entry. Kept unchanged: ' + file)
  }
}

if (import.meta.main) ensureDesktopProfile(resolve(process.argv[2]))
