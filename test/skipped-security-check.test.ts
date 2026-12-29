import type { AgentDriver } from '../src/drivers/types.ts'
import type { ReviewFindingProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { ok } from '../src/types.ts'
import { reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const SENTENCE = 'The separate security check did not run. It runs when these problems are fixed.'
const BUG: ReviewFindingProposal = { summary: 'The login check is skipped', proof: 'The guard returns early.', fix: 'Remove the early return.', severity: 'high', confidence: 95 }

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

function answer(findings: ReviewFindingProposal[], prNumber: number) {
  return ok({ finalText: '', proposals: [{ type: 'post_review' as const, prNumber, event: 'COMMENT' as const, body: '', comments: [], findings }] })
}

/** Reviews one changed file on this machine. The first turn reports `findings`. */
async function reviewFile(path: string, findings: ReviewFindingProposal[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'pulld-skipped-'))
  dirs.push(cwd)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), 'one\n')
  await writeFile(join(cwd, '.pulld.yaml'), 'reviewers: [correctness, security]\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, path), 'two\n')
  const show = async (...flags: string[]) => {
    let turns = 0
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async ({ job }) => answer(turns++ === 0 ? findings : [], job.repo.prNumber!),
      resume: async () => answer([], 1),
    }
    const out: string[] = []
    await runCli(['review', '--base', 'main', ...flags], {
      cwd,
      env: { HOME: cwd, XDG_CONFIG_HOME: cwd, PATH: '/usr/bin:/bin' },
      drivers: [driver],
      stdout: text => out.push(text),
      stderr: () => {},
      platform: 'linux',
      probeSandbox: () => true,
    })
    return { out: out.join(''), turns }
  }
  const text = await show()
  const json = JSON.parse((await show('--json')).out) as { securityCheckSkipped?: true, renderedMarkdown: string }
  return { ...text, json }
}

describe('a security check that waits for other problems', () => {
  it('is named on the screen, in --json and in the comment', async () => {
    const { out, turns, json } = await reviewFile('src/auth/session.ts', [BUG])
    expect(turns).toBe(1)
    expect(out).toContain('The login check is skipped')
    expect(out.replaceAll(/\s+/g, ' ').split(SENTENCE)).toHaveLength(2)
    expect(json.securityCheckSkipped).toBe(true)
    expect(json.renderedMarkdown).toContain(SENTENCE)
  })

  it.each([
    ['it ran', 'src/auth/session.ts', []],
    ['the change does not need it', 'docs/notes.md', [BUG]],
  ])('is not named when %s', async (_name, path, findings) => {
    const { out, json } = await reviewFile(path, findings)
    expect(out).not.toContain('security check')
    expect(json).not.toHaveProperty('securityCheckSkipped')
    expect(json.renderedMarkdown).not.toContain('security check')
  })

  it('is named in the comment of a GitHub review', async () => {
    const blocked = await reviewPullRequest({ jobs: [reviewed([BUG])], policy: TWO_PASSES })
    expect(blocked.comment).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(blocked.comment).toContain(SENTENCE)
    const clean = await reviewPullRequest({ jobs: [reviewed([]), reviewed([])], policy: TWO_PASSES })
    expect(clean.comment).not.toContain('security check')
  })
})
