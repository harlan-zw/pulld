import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { capturePullRequestDiffText } from '../src/action/state.ts'
import { readChangeSince } from '../src/new-lines.ts'
import { fitReviewDiff, leaveOutBuiltFiles, readingOrder } from '../src/review-diff.ts'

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
    expect(fitReviewDiff(diff, 10_000)).toEqual({ diff, truncated: false, omittedFiles: [], skippedFiles: [] })
  })

  it('keeps hand-written files first, then translations, then generated files', () => {
    const files = ['drizzle/meta/0001_snapshot.json', 'i18n/de.json', 'pnpm-lock.yaml', 'src/i18n/index.ts', 'test/a.snap'].map(path => addedFile(path, 1000))
    const [snapshot, translation, lockfile, source, snap] = files as [string, string, string, string, string]
    const size = files.join('').length
    expect(fitReviewDiff(files.join(''), size - 1)).toEqual({
      diff: source + translation + snapshot + lockfile,
      truncated: true,
      omittedFiles: ['test/a.snap'],
      skippedFiles: [],
    })
    expect(fitReviewDiff(files.join(''), source.length + translation.length)).toEqual({
      diff: source + translation,
      truncated: true,
      omittedFiles: ['test/a.snap'],
      skippedFiles: ['drizzle/meta/0001_snapshot.json', 'pnpm-lock.yaml'],
    })
    expect(snap).not.toBe('')
  })

  it('cuts only at the end of a file and still uses the room that is left', () => {
    const large = addedFile('src/a-large.ts', 5000)
    const small = addedFile('src/b-small.ts', 200)
    expect(fitReviewDiff(large + small, 1000)).toEqual({ diff: small, truncated: true, omittedFiles: ['src/a-large.ts'], skippedFiles: [] })
  })

  describe('a generated file that does not fit', () => {
    const code = addedFile('src/app.ts', 200)
    const fit = (path: string, isMarked = false) => fitReviewDiff(addedFile(path, 5000) + code, 1000, () => isMarked)

    // From nuxtseo.com: a script wrote 31,159 lines, and the review was red for ever.
    it.each(['apps/site/public/docs/api/openapi.json', 'openapi.json', 'docs/openapi.v1.yaml', 'packages/protocol/generated/schema.json', 'src/__generated__/types.json', 'pnpm-lock.yaml', 'drizzle/meta/0001_snapshot.json', 'layers/saas/migrations/20261225111245_fancy_omega_flight/snapshot.json'])('leaves %s to a person, because it holds only data', (path) => {
      expect(fit(path)).toEqual({ diff: code, truncated: false, omittedFiles: [], skippedFiles: [path] })
    })

    it.each(['dist/index.js', 'src/generated/client.ts', 'generated/package.json', '.github/generated/deploy.json', 'test/a.snap', 'openapi/handler.ts', 'src/huge.json', 'migrations/0001_users/migration.sql'])('still misses %s, because a name proves nothing about a program', (path) => {
      expect(fit(path)).toEqual({ diff: code, truncated: true, omittedFiles: [path], skippedFiles: [] })
      // The base branch can say that a tool wrote it.
      expect(fit(path, true)).toEqual({ diff: code, truncated: false, omittedFiles: [], skippedFiles: [path] })
    })

    it('misses code that a pull request renames to one', () => {
      const moved = `diff --git a/src/a.ts b/openapi.json\nsimilarity index 60%\nrename from src/a.ts\nrename to openapi.json\n--- a/src/a.ts\n+++ b/openapi.json\n@@ -1 +1 @@\n+${'x'.repeat(5000)}\n`
      expect(fitReviewDiff(moved + code, 1000)).toMatchObject({ truncated: true, omittedFiles: ['openapi.json'], skippedFiles: [] })
    })

    it('shows the start when nothing else changed', () => {
      const alone = fitReviewDiff(addedFile('openapi.json', 5000), 1000)
      expect(alone).toMatchObject({ truncated: false, omittedFiles: [], skippedFiles: ['openapi.json'] })
      expect(alone.diff).toMatch(/^diff --git a\/openapi\.json/)
    })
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
    expect(fitReviewDiff(tricky + addedFile('src/b.ts', 2000), 1000)).toEqual({ diff: tricky, truncated: true, omittedFiles: ['src/b.ts'], skippedFiles: [] })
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
    expect(fitReviewDiff('x'.repeat(50), 10)).toEqual({ diff: 'x'.repeat(10), truncated: true, omittedFiles: [], skippedFiles: [] })
  })
})

describe('capturing the diff of a pull request', () => {
  const big = `${'  /pkg@1.0.0: { resolution: { integrity: sha512-xxxxxxxxxxxxxxxx } }\n'.repeat(8000)}`

  async function pullRequest(base: Record<string, string>, head: Record<string, string>, change?: (repo: string, git: (...args: string[]) => string) => Promise<void>) {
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
    await change?.(repo, git)
    const headSha = await commit(head)
    const options = (ignorePaths?: string[]) => ({ headSha, ...(ignorePaths ? { ignorePaths } : {}) })
    const capture = (ignorePaths?: string[]) => capturePullRequestDiffText(repo, 'main', { baseSha, ...options(ignorePaths) })
    return Object.assign(capture, {
      /** What a push of all these files brings, after a review of the commit before it. */
      push: async (ignorePaths?: string[]) => {
        const now = (await capture(ignorePaths))!
        const nothing = { ...now, diff: '', files: [], skippedFiles: [] }
        // The rest of the change is much longer than this push.
        return readChangeSince(repo, { last: { head: baseSha, base: baseSha, diff: nothing }, now: { head: headSha, base: baseSha, diff: { ...now, diff: 'x'.repeat(1_000_000) } }, ignorePaths })
      },
    })
  }

  it('names a built file that it leaves out, also when nothing else changed', async () => {
    const mixed = await pullRequest({ 'dist/action.mjs': 'old\n' }, { 'dist/action.mjs': 'BACKDOOR\n', 'src/app.ts': 'export const a = 2\n' })
    const captured = await mixed()
    expect(captured).toMatchObject({ truncated: false, omittedFiles: [], skippedFiles: ['dist/action.mjs'] })
    expect(captured?.diff).toContain('+export const a = 2')
    expect(captured?.diff).not.toContain('BACKDOOR')

    const only = await pullRequest({ 'dist/action.mjs': 'old\n' }, { 'dist/action.mjs': 'BACKDOOR\n' })
    expect(await only()).toMatchObject({ diff: '', truncated: false, omittedFiles: [], skippedFiles: ['dist/action.mjs'], files: ['dist/action.mjs'] })
  })

  it('reads a source file that a pull request renames to a built file', async () => {
    const source = Array.from({ length: 20 }, (_, i) => `export const a${i} = ${i}`).join('\n')
    const moved = `diff --git a/src/a.ts b/dist/action.mjs\nsimilarity index 95%\nrename from src/a.ts\nrename to dist/action.mjs\n--- a/src/a.ts\n+++ b/dist/action.mjs\n@@ -1 +1 @@\n-${source.slice(0, 10)}\n+BACKDOOR\n`
    expect(leaveOutBuiltFiles(moved)).toEqual({ diff: moved, skippedFiles: [] })
  })

  it('reuses a result only after a push of ignored data files, and names them', async () => {
    const { push } = await pullRequest({}, { 'generated/schema.json': '{}\n' })
    expect(await push(['generated/**'])).toMatchObject({ isOnlyIgnoredData: true, files: ['generated/schema.json'] })
    expect(await push()).toMatchObject({ isOnlyIgnoredData: false, files: ['generated/schema.json'] })
  })

  it.each(['dist/index.js', 'dist/data.json', 'pnpm-lock.yaml', 'generated/package-lock.json', 'generated/client.ts', 'generated/run', 'generated/package.json', 'generated/tsconfig.build.json', 'generated/.eslintrc.json', 'generated/a.test.ts.snap', 'generated/deploy.yml', 'renovate.json', '.claude/settings.json', '.vscode/tasks.json', 'devcontainer.json', 'generated/.devcontainer/devcontainer.json', 'generated/hooks/hooks.json', 'generated/gradle-wrapper.properties'])('reviews a push of %s, because it can run code', async (path) => {
    const { push } = await pullRequest({}, { [path]: 'CHANGED\n' })
    expect(await push(['**'])).toMatchObject({ isOnlyIgnoredData: false, patch: expect.stringContaining('CHANGED') })
  })

  it.each([
    ['code is renamed to a data file', 'src/guard.ts', 'data/guard.json', false],
    ['a built file is renamed to a data file', 'dist/action.mjs', 'data/action.json', false],
    ['one data file is renamed to another', 'data/a.json', 'data/b.json', true],
  ] as const)('checks both names when %s', async (_case, from, to, expected) => {
    const { push } = await pullRequest({ [from]: 'verify(token)\n' }, {}, async (repo, git) => {
      await mkdir(dirname(join(repo, to)), { recursive: true })
      git('mv', from, to)
    })
    expect((await push(['data/**', 'dist/**']))?.isOnlyIgnoredData).toBe(expected)
  })

  it.each([
    ['a program', async (repo: string) => chmod(join(repo, 'data/a.json'), 0o755)],
    ['a link', async (repo: string) => {
      await rm(join(repo, 'data/a.json'))
      await symlink('../src/app.ts', join(repo, 'data/a.json'))
    }],
  ])('reviews a data file that turns into %s', async (_case, change) => {
    const { push } = await pullRequest({ 'data/a.json': '{}\n' }, {}, change)
    expect((await push(['data/**']))?.isOnlyIgnoredData).toBe(false)
  })

  it('reads the same diff whatever Git settings the machine has', async () => {
    const files = { 'src/app.ts': 'export const a = 2\n' }
    const plain = await (await pullRequest({}, files))()
    const odd = await pullRequest({}, files, async (_repo, git) => {
      for (const [key, value] of [['diff.noprefix', 'true'], ['diff.external', 'false'], ['diff.submodule', 'log'], ['diff.ignoreSubmodules', 'all'], ['color.ui', 'always']] as const)
        git('config', key, value)
    })
    expect(await odd()).toEqual(plain)
    expect(plain?.files).toEqual(['src/app.ts'])
    expect((await odd.push())?.patch).toBe(plain?.diff)
  })

  it('never reuses a result after a push of a built file', async () => {
    const only = await pullRequest({}, { 'dist/action.mjs': 'CHANGED\n' })
    expect(await only.push(['dist/**'])).toMatchObject({ files: ['dist/action.mjs'], isOnlyIgnoredData: false, patch: '' })
    const mixed = await pullRequest({}, { 'dist/action.mjs': 'CHANGED\n', 'README.md': 'hi\n' })
    expect(await mixed.push(['dist/**'])).toMatchObject({ files: ['README.md', 'dist/action.mjs'], isOnlyIgnoredData: false, patch: expect.not.stringContaining('CHANGED') })
  })

  it('gives the reviewer a small change beside a 540 KB lockfile, and names the lockfile', async () => {
    const capture = await pullRequest({ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, { 'pnpm-lock.yaml': big, 'src/app.ts': 'export const a = BUG\n' })
    const captured = await capture()
    expect(captured).toMatchObject({ truncated: false, omittedFiles: [], skippedFiles: ['pnpm-lock.yaml'] })
    expect(captured?.diff).toContain('+export const a = BUG')
  })

  it('moves a file back when the repository ignores it, or marks it as generated on the base', async () => {
    const large = `// ${'z'.repeat(300_000)}\n`
    const files = { 'api/schema.ts': large, 'src/z.ts': large }
    const marked = await pullRequest({ '.gitattributes': 'api/schema.ts linguist-generated\n' }, files)
    // A caller can cut the diff again, so it needs the marks too.
    expect(await marked()).toMatchObject({ omittedFiles: [], skippedFiles: ['api/schema.ts'], generatedFiles: ['api/schema.ts'] })
    const plain = await pullRequest({}, files)
    expect(await plain()).toMatchObject({ omittedFiles: ['src/z.ts'], skippedFiles: [] })
    expect(await plain(['api/**'])).toMatchObject({ omittedFiles: [], skippedFiles: ['api/schema.ts'] })
  })

  it('does not trust a generated mark that the pull request adds', async () => {
    const large = `// ${'z'.repeat(300_000)}\n`
    const capture = await pullRequest({}, { '.gitattributes': 'src/a.ts linguist-generated\n', 'src/a.ts': large, 'src/b.ts': large })
    expect((await capture())?.omittedFiles).toEqual(['src/b.ts'])
  })
})
