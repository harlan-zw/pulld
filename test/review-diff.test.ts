import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { capturePullRequestDiffText } from '../src/action/state.ts'
import { fitReviewDiff, readingOrder } from '../src/review-diff.ts'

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

  it('names hand-written files before translations and generated files', () => {
    expect(readingOrder(['a.snap', 'pnpm-lock.yaml', 'locales/de.json', 'src/app.ts', 'a.snap'])).toEqual(['src/app.ts', 'locales/de.json', 'a.snap', 'pnpm-lock.yaml'])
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

  // JavaScript also starts a line after these characters. Git does not.
  it.each(['\r', '\u2028', '\u2029'])('keeps hand-written code under its own name after %j', (separator) => {
    const evil = `${addedFile('src/evil.ts', 200)}+// ${separator}diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n+export const BACKDOOR = 1\n+${'e'.repeat(900)}\n`
    expect(fitReviewDiff(evil, 500).omittedFiles).toEqual(['src/evil.ts'])
  })

  it.each([
    ['a longer name with the same start', 'diff --git a/foo.ts b/foo2.ts\nsimilarity index 90%\nrename from foo.ts\nrename to foo2.ts\n--- a/foo.ts\n+++ b/foo2.ts\n@@ -1 +1 @@\n', 'foo2.ts'],
    ['a folder called a', 'diff --git a/a/foo.ts b/a/foo2.ts\nsimilarity index 90%\nrename from a/foo.ts\nrename to a/foo2.ts\n--- a/a/foo.ts\n+++ b/a/foo2.ts\n@@ -1 +1 @@\n', 'a/foo2.ts'],
    ['a rename with no other change', 'diff --git a/foo.ts b/foo2.ts\nsimilarity index 100%\nrename from foo.ts\nrename to foo2.ts\n', 'foo2.ts'],
    ['a deleted file', 'diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n', 'gone.ts'],
    ['a binary file with a space', 'diff --git a/img one.png b/img one.png\nindex 1..2 100644\nBinary files a/img one.png and b/img one.png differ\n', 'img one.png'],
    ['a mode change', 'diff --git a/bin/run b/bin/run\nold mode 100644\nnew mode 100755\n', 'bin/run'],
    ['a space in a text file', 'diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\t\n+++ b/a b.ts\t\n@@ -1 +1 @@\n', 'a b.ts'],
    ['a quoted name', 'diff --git "a/r\\303\\250gles \\"x\\".md" "b/r\\303\\250gles \\"x\\".md"\n--- "a/r\\303\\250gles \\"x\\".md"\n+++ "b/r\\303\\250gles \\"x\\".md"\n@@ -1 +1 @@\n', 'règles "x".md'],
    ['a quoted binary name', 'diff --git "a/\\303\\250.png" "b/\\303\\250.png"\nBinary files differ\n', 'è.png'],
  ])('names %s', (_case, header, name) => {
    expect(fitReviewDiff(`${header}+${'x'.repeat(500)}\n`, 100).omittedFiles).toEqual([name])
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
