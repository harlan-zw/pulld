import type { AgentDriver } from '../src/drivers/types.ts'
import type { LocalReviewOptions } from '../src/local-review.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLocalReview } from '../src/local-review.ts'
import { err, ok } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'pulld-local-diff-'))
  tempDirs.push(root)
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await writeFile(join(root, 'empty'), '')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], { cwd, encoding: 'utf8' }).trim()
  const write = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true })
      await writeFile(join(cwd, path), content)
    }
  }
  git('init', '-q', '-b', 'main')
  return { root, cwd, git, write }
}

/** Reviews with a stand-in agent, and returns the patch that the agent could read. */
async function review(cwd: string, options: Partial<LocalReviewOptions> = {}) {
  let patch = ''
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
    run: async ({ sandbox, job }) => {
      patch = await readFile(join(sandbox.workspaceDir, '.pulld-diff.patch'), 'utf8')
      return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: job.repo.prNumber!, event: 'COMMENT', body: 'Checked.', comments: [], findings: [] }] })
    },
    resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
  }
  const result = await runLocalReview({
    cwd,
    drivers: [driver],
    env: { HOME: cwd, XDG_CONFIG_HOME: cwd },
    bwrapAvailable: true,
    ...options,
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  return { patch, review: result.value }
}

const changedLines = (count: number) => Array.from({ length: count }, (_, index) => `    "package-${index}": "1.0.${index}",\n`).join('')

describe('the diff of a local review', () => {
  it.each(['committed', 'uncommitted'])('is the same with any Git settings of the machine (%s change)', async (state) => {
    const { root, cwd, git, write } = await repository()
    const lines = Array.from({ length: 40 }, (_, index) => `export const value${index} = ${index}\n`)
    await write({ 'src/money.ts': lines.join(''), 'src/old-name.ts': lines.join('// kept\n'), 'docs/größe.md': 'old\n', 'src/order.ts': 'b\nd\nd\na\nc\nb\n', 'src/list.ts': '// note\nfoo() {\n  1\n}\n', '.gitattributes': '*.ts diff=code\n' })
    // An empty folder stands for a submodule that is not checked out.
    await mkdir(join(cwd, 'vendor/library'), { recursive: true })
    git('add', '-A')
    git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/library`)
    git('commit', '-qm', 'chore: start')
    git('switch', '-qc', 'feature')
    git('mv', 'src/old-name.ts', 'src/new-name.ts')
    await write({ 'src/money.ts': lines.join('').replace('value20 = 20', 'value20 = 0').replace('value30 = 30', 'value30 = 0'), 'docs/größe.md': 'new\n', 'src/order.ts': 'a\na\nb\na\nb\nc\n', 'src/list.ts': '// note\nbar() {\n  1\n}\n\n// note\nfoo() {\n  1\n}\n' })
    git('add', '-A')
    git('update-index', '--add', '--cacheinfo', `160000,${'2'.repeat(40)},vendor/library`)
    if (state === 'committed')
      git('commit', '-qm', 'feat: change')
    const plain = await review(cwd)

    await writeFile(join(root, 'hostile'), `
[color]
  ui = always
[core]
  quotePath = false
  abbrev = 20
  attributesFile = ${join(root, 'attributes')}
[diff]
  noprefix = true
  mnemonicPrefix = true
  submodule = log
  ignoreSubmodules = all
  relative = true
  renames = false
  context = 0
  interHunkContext = 9
  algorithm = patience
  indentHeuristic = false
  suppressBlankEmpty = true
  orderFile = ${join(root, 'order')}
  external = false
[diff "code"]
  textconv = "echo hidden #"
  command = false
`)
    await writeFile(join(root, 'attributes'), 'src/money.ts binary\n')
    await writeFile(join(root, 'order'), 'vendor/*\nsrc/new-name.ts\n')
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'hostile'))
    vi.stubEnv('GIT_DIFF_OPTS', '--unified=0')
    vi.stubEnv('GIT_EXTERNAL_DIFF', 'false')
    const hostile = await review(cwd)

    expect(plain.patch).toContain('value20 = 0')
    expect(plain.patch).toContain('rename to src/new-name.ts')
    expect(plain.patch).toContain(`Subproject commit ${'2'.repeat(40)}`)
    expect(hostile.patch).toBe(plain.patch)
    expect(hostile.review.reviewContext).toEqual(plain.review.reviewContext)
  })

  it('keeps the code when a lockfile fills the limit, names the lockfile, and is never Ready', async () => {
    const { cwd, git, write } = await repository()
    await write({ 'package-lock.json': '{}\n', 'src/money.ts': 'export const fee = 5\n' })
    git('add', '-A')
    git('commit', '-qm', 'chore: start')
    git('switch', '-qc', 'feature')
    await write({ 'package-lock.json': `{\n${changedLines(20_000)}}\n`, 'src/money.ts': 'export const fee = 0\n' })
    git('commit', '-qam', 'feat: change')
    const { patch, review: result } = await review(cwd)
    expect(patch).toContain('+export const fee = 0')
    expect(patch).not.toContain('package-19999')
    expect(result.verdict).toBe('review')
    expect(result.renderedMarkdown).toContain('package-lock.json')
    expect(result.renderedMarkdown).not.toContain('🟢 **Ready**')
  })

  it('shows a lockfile that fits, after the code', async () => {
    const { cwd, git, write } = await repository()
    await write({ 'package-lock.json': '{}\n', 'src/money.ts': 'export const fee = 5\n' })
    git('add', '-A')
    git('commit', '-qm', 'chore: start')
    git('switch', '-qc', 'feature')
    await write({ 'package-lock.json': `{\n${changedLines(20)}}\n`, 'src/money.ts': 'export const fee = 0\n' })
    git('commit', '-qam', 'feat: change')
    const { patch } = await review(cwd)
    expect(patch).toContain('+export const fee = 0')
    expect(patch).toContain('package-19')
  })
})

describe('the diff of review --pr', () => {
  /** Reviews a pull request that changes `sections`, in this order. Its program cuts long output, like the real one. */
  async function reviewPullRequest(sections: Record<string, string>) {
    const { cwd } = await repository()
    const [base, head] = ['1'.repeat(40), '2'.repeat(40)]
    const compare = `repos/acme/app/compare/${base}...${head}`
    const paths = Object.keys(sections)
    const patchText = paths.map(path => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,9 @@\n${sections[path]}`).join('')
    const answers: Record<string, unknown> = {
      'repos/acme/app/pulls/7': { number: 7, state: 'open', title: 'feat: change', body: '', changed_files: paths.length, base: { ref: 'main', sha: base, repo: { full_name: 'acme/app' } }, head: { ref: 'feature', sha: head, repo: { full_name: 'acme/app' } } },
      [compare]: { files: paths.map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1, patch: '@@' })) },
    }
    return review(cwd, {
      prNumber: 7,
      exec: async (command, args, options) => {
        if (command === 'git')
          return args[0] === 'remote' ? { exitCode: 0, stdout: 'https://github.com/acme/app.git\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' }
        if (args.includes('Accept: application/vnd.github.v3.diff'))
          return { exitCode: 0, stdout: patchText.slice(0, options?.maxOutputChars ?? 512 * 1024), stderr: '' }
        const answer = answers[args.find(arg => arg.startsWith('repos/')) ?? '']
        return answer ? { exitCode: 0, stdout: JSON.stringify(answer), stderr: '' } : { exitCode: 1, stdout: '', stderr: 'HTTP 404 Not Found' }
      },
    })
  }
  const money = '-export const fee = 5\n+export const fee = 0\n'

  it('names a built file that nobody read, and never calls the change clean', async () => {
    const { patch, review: result } = await reviewPullRequest({ 'dist/action.mjs': '+minified()\n', 'src/money.ts': money })
    expect(patch).not.toContain('minified()')
    expect(result.outcome).toBe('look')
    expect(result.renderedMarkdown).toContain('**Please check that `dist/action.mjs` matches the code. No problems found in the rest.**')
    expect(result.renderedMarkdown).toContain('Not read: `dist/action.mjs`. Pulldemon does not read built files.')
  })

  it('keeps the code when a lockfile fills the limit', async () => {
    const { patch, review: result } = await reviewPullRequest({ 'package-lock.json': changedLines(20_000).replace(/^(?=.)/gm, '+'), 'src/money.ts': money })
    expect(patch).toContain('+export const fee = 0')
    expect(result.renderedMarkdown).toContain('package-lock.json')
    expect(result.verdict).toBe('review')
  })

  it('names the file where a very large change is cut, and every file after it', async () => {
    const { patch, review: result } = await reviewPullRequest({
      'a.txt': `+${'a'.repeat(32 * 1024 * 1024 - 1000)}\n`,
      'src/cut.ts': '+export {}\n'.repeat(1000),
      'src/money.ts': money,
    })
    expect(patch).toContain('src/cut.ts')
    expect(result.renderedMarkdown).toContain('The change is over 512 KB. Not read: `src/cut.ts`, `src/money.ts` and 1 more.')
  })

  it('redacts each file on its own', async () => {
    const { patch } = await reviewPullRequest({ 'src/a.ts': '+// -----BEGIN PRIVATE KEY-----\n', 'src/money.ts': money, 'src/z.ts': '+// -----END PRIVATE KEY-----\n' })
    expect(patch).toContain('+export const fee = 0')
  })

  it('shows no part of a private key when the limit cuts it', async () => {
    const { patch } = await reviewPullRequest({ 'notes.txt': `+start\n${'+text\n'.repeat(87_000)}+-----BEGIN PRIVATE KEY-----\n${'+MIIEvAIBADANBgkqhkiG9w0BAQ\n'.repeat(400)}+-----END PRIVATE KEY-----\n` })
    expect(patch).toContain('+start')
    expect(patch).toContain('[REDACTED_PRIVATE_KEY]')
    expect(patch).not.toContain('MIIEvAIBADANBgkqhkiG9w0BAQ')
    expect(patch).not.toContain('END PRIVATE KEY')
  })
})
