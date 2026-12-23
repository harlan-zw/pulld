import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { capturePullRequestDiffText } from '../src/action/state.ts'
import { fitReviewDiff } from '../src/review-diff.ts'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** One added file whose diff section is a little longer than `size`. */
function addedFile(path: string, size: number): string {
  const lines = Array.from({ length: Math.ceil(size / 50) }, () => `+${path.at(0)}${'x'.repeat(48)}\n`)
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.join('')}`
}

describe('fitting a pull request diff into the review limit', () => {
  it('returns a diff that fits without any change', () => {
    const diff = addedFile('pnpm-lock.yaml', 200) + addedFile('src/app.ts', 200)
    expect(fitReviewDiff(diff, 10_000)).toEqual({ diff, truncated: false, omittedFiles: [] })
  })

  it('keeps hand-written files first, then translations, then generated files', () => {
    const files = ['drizzle/meta/0001_snapshot.json', 'i18n/de.json', 'pnpm-lock.yaml', 'src/i18n/index.ts', 'test/a.snap'].map(path => addedFile(path, 1000))
    const [snapshot, translation, lockfile, source, snap] = files as [string, string, string, string, string]
    const size = files.join('').length
    expect(fitReviewDiff(files.join(''), size - 1)).toEqual({
      diff: source + translation + snapshot + lockfile,
      truncated: true,
      omittedFiles: ['test/a.snap'],
    })
    expect(fitReviewDiff(files.join(''), source.length + translation.length)).toEqual({
      diff: source + translation,
      truncated: true,
      omittedFiles: ['drizzle/meta/0001_snapshot.json', 'pnpm-lock.yaml', 'test/a.snap'],
    })
    expect(snap).not.toBe('')
  })

  it('cuts only at the end of a file and still uses the room that is left', () => {
    const large = addedFile('src/a-large.ts', 5000)
    const small = addedFile('src/b-small.ts', 200)
    expect(fitReviewDiff(large + small, 1000)).toEqual({ diff: small, truncated: true, omittedFiles: ['src/a-large.ts'] })
  })

  it('shows the start of one file that is larger than the limit, and still names it', () => {
    const fitted = fitReviewDiff(addedFile('src/huge.ts', 5000), 1000)
    expect(fitted).toMatchObject({ truncated: true, omittedFiles: ['src/huge.ts'] })
    expect(fitted.diff.length).toBeLessThanOrEqual(1000)
    expect(fitted.diff).toMatch(/^diff --git[\s\S]+\n$/)
  })

  it('treats a line that looks like a header inside a change as content', () => {
    const tricky = `${addedFile('src/a.ts', 200)}+diff --git a/x b/x\n`
    expect(fitReviewDiff(tricky + addedFile('src/b.ts', 2000), 1000)).toEqual({ diff: tricky, truncated: true, omittedFiles: ['src/b.ts'] })
  })

  it('never reports a clipped text without headers as complete', () => {
    expect(fitReviewDiff('x'.repeat(50), 10)).toEqual({ diff: 'x'.repeat(10), truncated: true, omittedFiles: [] })
  })
})

describe('capturing the diff of a pull request', () => {
  const big = `${'  /pkg@1.0.0: { resolution: { integrity: sha512-xxxxxxxxxxxxxxxx } }\n'.repeat(4000)}`

  async function pullRequest(base: Record<string, string>, head: Record<string, string>) {
    const repo = await mkdtemp(join(tmpdir(), 'pulld-fit-diff-'))
    tempDirs.push(repo)
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const commit = async (files: Record<string, string>) => {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(repo, path)), { recursive: true })
        await writeFile(join(repo, path), content)
      }
      git('add', '-A')
      git('commit', '-m', 'change')
      return git('rev-parse', 'HEAD')
    }
    git('init', '-b', 'main')
    const baseSha = await commit({ 'src/app.ts': 'export const a = 1\n', ...base })
    const headSha = await commit(head)
    return (ignorePaths?: string[]) => capturePullRequestDiffText(repo, 'main', { baseSha, headSha, ...(ignorePaths ? { ignorePaths } : {}) })
  }

  it('gives the reviewer a small change beside a 270 KB lockfile, and names the lockfile', async () => {
    const capture = await pullRequest({ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, { 'pnpm-lock.yaml': big, 'src/app.ts': 'export const a = BUG\n' })
    const captured = await capture()
    expect(captured).toMatchObject({ truncated: true, omittedFiles: ['pnpm-lock.yaml'] })
    expect(captured?.diff).toContain('+export const a = BUG')
  })

  it('moves a file back when the repository ignores it, or marks it as generated on the base', async () => {
    const large = `// ${'z'.repeat(150_000)}\n`
    const files = { 'api/schema.ts': large, 'src/z.ts': large }
    const marked = await pullRequest({ '.gitattributes': 'api/schema.ts linguist-generated\n' }, files)
    expect((await marked())?.omittedFiles).toEqual(['api/schema.ts'])
    const plain = await pullRequest({}, files)
    expect((await plain())?.omittedFiles).toEqual(['src/z.ts'])
    expect((await plain(['api/**']))?.omittedFiles).toEqual(['api/schema.ts'])
  })

  it('does not trust a generated mark that the pull request adds', async () => {
    const large = `// ${'z'.repeat(150_000)}\n`
    const capture = await pullRequest({}, { '.gitattributes': 'src/a.ts linguist-generated\n', 'src/a.ts': large, 'src/b.ts': large })
    expect((await capture())?.omittedFiles).toEqual(['src/b.ts'])
  })
})
