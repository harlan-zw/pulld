import type { AgentDriver } from '../src/drivers/types.ts'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { err, ok } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const PROGRAM = 'node_modules/pulldemon/bin/pulld.mjs'
const installed = `.npm-global/lib/${PROGRAM}`
const through = { npx: { npm_command: 'exec', npm_lifecycle_event: 'npx' }, bunx: { npm_command: 'exec', npm_lifecycle_event: 'bunx' } }
const DAY = 86_400_000
const released = '2026-12-24'

let github: Awaited<ReturnType<typeof fakeGitHub>>
let root: string

beforeEach(async () => {
  github = await fakeGitHub({ 'app.ts': 'export const a = 1\n' }, { 'app.ts': 'export const a = 2\n' })
  root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-release-')))
})

afterEach(async () => {
  await github.remove()
  await rm(root, { recursive: true, force: true })
})

const agent: AgentDriver = {
  id: 'claude',
  probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
  run: async ({ job }) => ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: job.repo.prNumber!, event: 'COMMENT', body: 'Checked.', comments: [], findings: [] }] }),
  resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
}

async function run(args: string[], { program = installed, days = 31, env = through.npx, isTerminal = true, releasedAt = released as string | null, driver = agent, repositories = [] as string[] }: {
  program?: string
  days?: number
  env?: NodeJS.ProcessEnv
  isTerminal?: boolean
  releasedAt?: string | null
  driver?: AgentDriver
  repositories?: string[]
} = {}) {
  await mkdir(dirname(join(root, program)), { recursive: true })
  await writeFile(join(root, program), '')
  for (const repository of repositories) {
    await mkdir(join(root, repository, '.git'), { recursive: true })
    await writeFile(join(root, repository, '.git/HEAD'), '')
  }
  const written: string[] = []
  const code = await runCli(args, {
    cwd: github.checkout,
    env: { ...github.env, ...env },
    platform: 'linux',
    probeSandbox: () => true,
    drivers: [driver],
    pulldBin: join(root, program),
    release: { version: '0.29.1', ...(releasedAt ? { releasedAt } : {}) },
    isTerminal,
    now: () => Date.parse(released) + days * DAY,
    stdout: text => void written.push(`out ${text}`),
    stderr: text => void written.push(`err ${text}`),
  })
  return { code, written, text: written.join('') }
}

const line = 'npx started the copy that you installed, 0.29.1 from 24 December 2026. To update it, run: npm install --global pulldemon@latest\n'
const review = ['review', '--pr', '7', '--preset', 'rapid']

describe('an installed copy that npx starts', () => {
  it('is named after the result when it is over 30 days old', async () => {
    const { written, code } = await run(review)
    expect(code).toBe(0)
    expect(written.at(-1)).toBe(`err ${line}`)
    expect(written.at(-2)).toMatch(/^out /)
    expect(written.filter(text => text.includes('npx started'))).toHaveLength(1)
  })

  it.each([
    ['a newer copy', { days: 30 }],
    ['a copy that npx downloaded', { program: `.npm/_npx/1a2b/${PROGRAM}` }],
    ['a dev dependency', { program: `code/app/${PROGRAM}`, repositories: ['code/app'] }],
    ['a clone', { program: 'code/pulld/bin/pulld.mjs', repositories: ['code/pulld'] }],
    ['a folder of its own', { program: `tools/${PROGRAM}` }],
    ['a start without npx', { env: {} }],
    ['bunx', { env: through.bunx }],
    ['a file or a pipe', { isTerminal: false }],
    ['CI', { env: { ...through.npx, CI: 'true' } }],
    ['the source, which has no date', { releasedAt: null }],
  ])('says nothing for %s', async (_name, options) => {
    expect((await run(review, options)).text).not.toContain('npx started')
  })

  it('says nothing with --json, or without a result', async () => {
    expect((await run([...review, '--json'])).text).not.toContain('npx started')
    const failed = await run(['review', '--pr', '99'])
    expect(failed.code).toBe(1)
    expect(failed.text).not.toContain('npx started')
  })
})

describe('doctor', () => {
  it.each([
    [installed, [], 'This is the copy that you installed'],
    [`.nvm/versions/node/v24/lib/${PROGRAM}`, ['.nvm'], 'This is the copy that you installed'],
    [`.npm/_npx/1a2b/${PROGRAM}`, [], 'npx downloaded this copy'],
    [`.cache/pnpm/dlx/1a2b/${PROGRAM}`, [], 'A package manager downloaded this copy for one run'],
    [`code/app/${PROGRAM}`, ['code/app'], 'This copy belongs to a project'],
    ['code/pulld/bin/pulld.mjs', ['code/pulld'], 'This is a clone'],
    [`tools/${PROGRAM}`, [], 'This copy has its own folder'],
  ])('always says which copy runs: %s', async (program, repositories, place) => {
    for (const options of [{ days: 0, env: {} }, { days: 400 }]) {
      const { text } = await run(['doctor'], { program, repositories, ...options })
      expect(text).toContain(`[PASS] Pulldemon: 0.29.1 from 24 December 2026. ${place}: ${join(root, program, '../..')}.\n`)
      expect(text).not.toContain('npx started')
    }
  })

  it('leaves the date out when it has none', async () => {
    expect((await run(['doctor'], { releasedAt: null })).text).toContain('[PASS] Pulldemon: 0.29.1. This is the copy')
  })
})
