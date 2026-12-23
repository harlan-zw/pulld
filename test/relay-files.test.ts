import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import { listRelayFiles, writeWatchList } from '../scripts/relay-files.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const workflow = readFileSync(join(root, '.github/workflows/deploy-relay.yml'), 'utf8')
const { on } = parse(workflow) as { on: Record<'pull_request' | 'push', { paths: string[] }> }

// A file that is missing here changes on main, and the relay keeps the old one. Run `pnpm relay:files` to fix this.
it.each(['pull_request', 'push'] as const)('checks and deploys the relay when a file in its bundle changes (%s)', (event) => {
  expect(on[event].paths).toContain('relay/**')
  expect(on[event].paths.filter(path => path.startsWith('src/'))).toEqual(listRelayFiles(root))
})

/** Writes a small repository with a relay, and returns its folder. */
function makeRepository(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pulld-relay-files-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries({ 'relay/wrangler.jsonc': '{ "main": "src/private.ts" }', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

it('follows every import that reaches the bundle, from every entry file', () => {
  const dir = makeRepository({
    'relay/wrangler.public.jsonc': '{ "main": "src/public.ts" }',
    'relay/src/private.ts': 'export { a } from "./index.ts"',
    'relay/src/public.ts': 'export * from "../../src/public-only.ts"',
    'relay/src/index.ts': 'import { WorkerEntrypoint } from "cloudflare:workers"\nimport { a, type A } from "../../src/a.ts"\nimport "../../src/effect.ts"\nimport type { B } from "../../src/type-only.ts"\nexport const load = () => import("../../src/lazy.ts")\nexport { a }',
    'src/a.ts': 'import { b } from "./deep/b.ts"\nimport data from "./data.json" with { type: "json" }\nexport type { B } from "./type-only.ts"\nexport interface A {}\nexport const a = [b, data]',
    'src/deep/b.ts': 'import { a } from "../a.ts"\nexport const b = () => a',
    'src/data.json': '{}',
    'src/effect.ts': '',
    'src/lazy.ts': '',
    'src/public-only.ts': '',
    'src/type-only.ts': 'export interface B {}',
    'src/unused.ts': '',
  })
  expect(listRelayFiles(dir)).toEqual(['src/a.ts', 'src/data.json', 'src/deep/b.ts', 'src/effect.ts', 'src/lazy.ts', 'src/public-only.ts'])
})

it('stops when an import cannot be followed', () => {
  expect(() => listRelayFiles(makeRepository({ 'relay/src/private.ts': 'import "../../src/gone.ts"' }))).toThrow('src/gone.ts')
  expect(() => listRelayFiles(makeRepository({ 'relay/src/private.ts': 'export const load = (name: string) => import(name)' }))).toThrow('relay/src/private.ts')
})

it('writes the list into both events, and changes nothing else', () => {
  expect(writeWatchList(workflow, on.push.paths.filter(path => path.startsWith('src/')))).toBe(workflow)
  const { on: written } = parse(writeWatchList(workflow, ['src/new.ts'])) as { on: typeof on }
  expect(written.push.paths).toEqual(['relay/**', 'src/new.ts', '.github/workflows/deploy-relay.yml'])
  expect(written.pull_request.paths).toEqual(['relay/**', 'src/new.ts', 'scripts/promote-public-relay.ts', '.github/workflows/deploy-relay.yml'])
})
