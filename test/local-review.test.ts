import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { parseGitNumstat, parseReviewTarget, runLocalReview } from '../src/local-review.ts'
import { err, ok } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('local-first pulld review helpers', () => {
  it('parses local diff, PR numbers, PR URLs, and git refs cleanly', () => {
    expect(parseReviewTarget(undefined)).toEqual({ _tag: 'LocalDiff' })
    expect(parseReviewTarget('42')).toEqual({ _tag: 'PullRequest', prNumber: 42 })
    expect(parseReviewTarget('#108')).toEqual({ _tag: 'PullRequest', prNumber: 108 })
    expect(parseReviewTarget('https://github.com/acme/app/pull/77')).toEqual({
      _tag: 'PullRequest',
      prNumber: 77,
      repository: 'acme/app',
    })
    expect(parseReviewTarget('origin/main..HEAD')).toEqual({ _tag: 'GitRef', ref: 'origin/main..HEAD' })
  })

  it('parses git diff --numstat including renames and binary files', () => {
    const parsed = parseGitNumstat([
      '12\t3\tsrc/auth.ts',
      '4\t1\tsrc/{old => new}/handler.ts',
      '-\t-\tassets/icon.png',
    ].join('\n'))
    expect(parsed).toEqual([
      { path: 'src/auth.ts', status: 'modified', additions: 12, deletions: 3, previousFilename: null },
      { path: 'src/new/handler.ts', status: 'renamed', additions: 4, deletions: 1, previousFilename: null },
      { path: 'assets/icon.png', status: 'modified', additions: 0, deletions: 0, previousFilename: null },
    ])
  })
})

describe('local-first pulld review execution', () => {
  it('reviews local git diff using .pulld.yaml and trusted rule files with zero relay or GitHub Actions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-local-review-'))
    tempDirs.push(dir)
    await writeFile(join(dir, '.pulld.yaml'), 'preset: strict\nreviewPrompt: Check token expiry.\n', 'utf8')
    await writeFile(join(dir, 'AGENTS.md'), 'Always validate bearer tokens in constant time.\n', 'utf8')

    let capturedPrompt = ''
    const mockDriver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Signed in' }),
      run: async (ctx: DriverRunContext) => {
        capturedPrompt = ctx.userPrompt
        return ok({
          finalText: 'Found one blocking issue.',
          proposals: [{
            type: 'post_review',
            prNumber: 0,
            event: 'REQUEST_CHANGES',
            body: 'Missing expiry check on session token.',
            comments: [],
            worth: 4,
            value: 75,
            visionFit: 'Aligned',
            scopeFit: 'Focused',
            findings: [{
              summary: 'Token expiry is not checked',
              proof: 'src/auth.ts skips exp comparison.',
              fix: 'Reject tokens when now >= payload.exp.',
              severity: 'high',
              confidence: 92,
              path: 'src/auth.ts',
              line: 14,
            }],
          }],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const stdout: string[] = []
    const code = await runCli(['review', '--base', 'main'], {
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      drivers: [mockDriver],
      exec: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'remote')
          return { exitCode: 0, stdout: 'https://github.com/acme/app.git\n', stderr: '' }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD')
          return { exitCode: 0, stdout: 'a'.repeat(40), stderr: '' }
        if (cmd === 'git' && args[0] === 'diff' && args[1] === '--unified=3')
          return { exitCode: 0, stdout: 'diff --git a/src/auth.ts b/src/auth.ts\n+export const check = () => true\n', stderr: '' }
        if (cmd === 'git' && args[0] === 'diff' && args[1] === '--numstat')
          return { exitCode: 0, stdout: '5\t1\tsrc/auth.ts\n', stderr: '' }
        return { exitCode: 1, stdout: '', stderr: `unexpected: ${cmd} ${args.join(' ')}` }
      },
      stdout: c => stdout.push(c),
      stderr: () => {},
    })

    expect(code).toBe(1)
    expect(capturedPrompt).toContain('Policy preset: strict')
    expect(capturedPrompt).toContain('Check token expiry.')
    expect(capturedPrompt).toContain('Always validate bearer tokens in constant time.')
    const text = stdout.join('')
    expect(text).toContain('Blocked (main..HEAD)')
    expect(text).toContain('Token expiry is not checked')
    expect(text).toContain('Reviewed locally via pulldemon')
  })

  it('reads PR diff via gh and posts canonical review comment with --post', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-local-pr-'))
    tempDirs.push(dir)

    let postedBody = ''
    const mockDriver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true, detail: 'Signed in' }),
      run: async () => ok({
        finalText: 'Looks good.',
        proposals: [{
          type: 'post_review',
          prNumber: 42,
          event: 'APPROVE',
          body: 'Clean documentation fix.',
          comments: [],
          worth: 3,
          value: 80,
          visionFit: 'Aligned',
          scopeFit: 'Focused',
          findings: [],
        }],
      }),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const res = await runLocalReview({
      prNumber: 42,
      post: true,
      preset: 'rapid',
      driver: 'codex',
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      drivers: [mockDriver],
      exec: async (cmd, args, opts) => {
        if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              number: 42,
              title: 'docs: fix typo',
              body: 'Fixes a typo in README.',
              baseRefName: 'main',
              headRefOid: 'b'.repeat(40),
              url: 'https://github.com/acme/app/pull/42',
              files: [{ path: 'README.md', additions: 1, deletions: 1 }],
            }),
            stderr: '',
          }
        }
        if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'diff')
          return { exitCode: 0, stdout: 'diff --git a/README.md b/README.md\n-typo\n+fixed\n', stderr: '' }
        if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'comment') {
          postedBody = opts?.input ?? ''
          return { exitCode: 0, stdout: 'https://github.com/acme/app/pull/42#issuecomment-99\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected ${cmd}` }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return
    expect(res.value.verdict).toBe('ready')
    expect(res.value.preset).toBe('rapid')
    expect(res.value.backend).toBe('codex')
    expect(res.value.postedUrl).toBe('https://github.com/acme/app/pull/42#issuecomment-99')
    expect(postedBody).toContain('<!-- pulld:overview:pr-42 -->')
    expect(postedBody).toContain('<sub>Reviewed locally via <a href="https://pulld.dev">pulldemon</a></sub>')
  })

  it('returns no_changes without invoking any driver when diff is empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-local-empty-'))
    tempDirs.push(dir)
    let driverCalled = false
    const mockDriver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Signed in' }),
      run: async () => {
        driverCalled = true
        return err({ _tag: 'Permanent', message: 'should not run' })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const res = await runLocalReview({
      baseRef: 'main',
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      drivers: [mockDriver],
      exec: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'remote')
          return { exitCode: 1, stdout: '', stderr: '' }
        if (cmd === 'git' && args[0] === 'rev-parse')
          return { exitCode: 0, stdout: 'c'.repeat(40), stderr: '' }
        if (cmd === 'git' && args[0] === 'diff')
          return { exitCode: 0, stdout: '', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value.status).toBe('no_changes')
    expect(driverCalled).toBe(false)
  })
})
