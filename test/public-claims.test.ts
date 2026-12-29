import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const publicText = [
  'README.md',
  'COMPLIANCE.md',
  'action.yml',
  ...['docs', 'website/app', 'website/content'].flatMap(folder => readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.(?:md|vue|ts)$/.test(file))
    .map(file => join(folder, file))),
]

// The relay reads job details and results, so only the snapshot is encrypted.
// The GitHub account behind the old command mention belongs to someone else.
it.each([
  ['zero risk', /zero[- ]risk/i],
  ['zero knowledge', /zero[- ]knowledge/i],
  ['a relay that sees only ciphertext', /ciphertext only/i],
  ['a key that is not on sale yet', /coming soon/i],
  ['a mention of an account that is not ours', /(?<![\w/])@pulld\b/i],
  ['a custom brand that buyers cannot get', /white-?label/i],
  ['a setting that does not exist', /relay-mode|provider: (?:http|claude)\b/],
])('never promises %s in public text', (_claim, pattern) => {
  expect(publicText.filter(file => pattern.test(readFileSync(join(root, file), 'utf8')))).toEqual([])
})
