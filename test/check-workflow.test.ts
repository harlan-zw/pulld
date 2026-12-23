import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'

const workflow = parse(readFileSync(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, { if?: string, steps: { run?: string }[] }>
}
const gate = workflow.jobs.check!

function gateStatus(changes: string, code: string, suites: string): number | null {
  return spawnSync('bash', ['-e', '-c', gate.steps[0]!.run!], {
    env: { PATH: process.env.PATH, CHANGES: changes, CODE: code, SUITES: suites },
  }).status
}

// GitHub accepts a skipped required job, so the gate must never skip.
it('always runs the required check', () => {
  expect(gate.if).toBe('always()')
})

it.each([
  ['success', 'false', 'skipped'],
  ['success', 'true', 'success'],
])('passes when changes=%s code=%s suites=%s', (changes, code, suites) => {
  expect(gateStatus(changes, code, suites)).toBe(0)
})

it.each([
  ['failure', '', 'skipped'],
  ['cancelled', '', 'skipped'],
  ['success', '', 'skipped'],
  ['success', 'true', 'skipped'],
  ['success', 'true', 'failure'],
  ['success', 'true', 'cancelled'],
])('fails when changes=%s code=%s suites=%s', (changes, code, suites) => {
  expect(gateStatus(changes, code, suites)).toBe(1)
})

/** Runs the real script on one commit that a pull request would add. */
function codeChanged(change: (git: (...args: string[]) => string, repo: string) => void): string {
  const repo = mkdtempSync(join(tmpdir(), 'pulld-ci-changes-'))
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q')
  mkdirSync(join(repo, 'src'))
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'src/auth.ts'), 'export const allowed = (user: string) => user === "owner"\n')
  writeFileSync(join(repo, 'docs/guide.md'), '# Guide\n')
  git('add', '-A')
  git('commit', '-qm', 'chore: start')
  const base = git('rev-parse', 'HEAD')
  change(git, repo)
  git('commit', '-qam', 'chore: change')
  const event = join(repo, '.git/event.json')
  writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: git('rev-parse', 'HEAD') } } }))
  return execFileSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/ci-changes.ts', import.meta.url))], {
    cwd: repo,
    env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: event },
    encoding: 'utf8',
  }).trim()
}

it('runs the suites when a rename turns code into text', () => {
  expect(codeChanged(git => git('mv', 'src/auth.ts', 'docs/auth.md'))).toBe('code=true')
})

it.each(['plugins/pulldemon/README.md', 'test/fixtures/left/answers/timeout.opus.md'])('runs the suites when text that a test reads changes: %s', (path) => {
  expect(codeChanged((git, repo) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), '# Text\n')
    git('add', '-A')
  })).toBe('code=true')
})

it('skips the suites when only text changes', () => {
  expect(codeChanged((_git, repo) => writeFileSync(join(repo, 'docs/guide.md'), '# New guide\n'))).toBe('code=false')
})
