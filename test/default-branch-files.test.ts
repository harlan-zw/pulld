import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { createHistory } from './fixtures/history.ts'
import { reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const file = (name: string, version = 1) => `export const ${name} = ${version}\n`
const start = { 'src/a.ts': file('a'), 'src/b.ts': file('b'), 'src/c.ts': file('c'), 'src/old.ts': `${file('old')}${file('name')}` }

/** The files of the patch that the agent got. */
const read = (patch = '') => [...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map(([, path]) => path!).sort()

/** `feat/parent` starts at the first commit, and `main` goes on without it. */
function mainMovesOn(settings = 'preset: balanced\n') {
  const history = createHistory({ ...start, '.pulld.yaml': settings })
  history.on('feat/parent')
  const baseSha = history.commit({ 'src/parent.ts': file('parent') })
  history.on('main')
  const defaultSha = history.commit({ 'src/a.ts': file('a', 2), 'src/new.ts': file('added'), 'src/old.ts': null, 'src/moved.ts': start['src/old.ts'] })
  history.on('feat/parent')
  history.on('change')
  return { ...history, baseBranch: 'feat/parent', baseSha, defaultSha }
}

const review = (history: NonNullable<Scenario['history']>, more: Partial<Scenario> = {}) => reviewPullRequest({ history, jobs: [reviewed([])], ...more })

describe('files that are already on the default branch', () => {
  it('are named and not read', async () => {
    const history = mainMovesOn()
    history.commit({ 'src/b.ts': file('b', 2) })
    const headSha = history.merge('main')
    const seen = await review({ ...history, headSha })
    expect(read(seen.sent[0]?.patch)).toEqual(['src/b.ts'])
    expect(seen.sent[0]?.context.alreadyMerged).toEqual({ branch: 'main', files: ['src/a.ts', 'src/moved.ts', 'src/new.ts'], count: 3 })
    expect(seen.job?.prompt).toContain('`alreadyMerged`')
    expect(seen.comment).toContain('1 of 4 changed files. Already on `main`, so not read here: `src/a.ts`, `src/moved.ts` and 1 more.')
    expect(seen).toMatchObject({ check: 'success', jobFails: false })
  })

  it('are not read by the security check either', async () => {
    const history = mainMovesOn(TWO_PASSES)
    history.commit({ 'src/b.ts': file('b', 2) })
    const headSha = history.merge('main')
    const seen = await review({ ...history, headSha })
    expect(seen.sent.map(({ patch, context }) => [read(patch), context.alreadyMerged])).toEqual(Array.from({ length: 2 }, () => [['src/b.ts'], { branch: 'main', files: ['src/a.ts', 'src/moved.ts', 'src/new.ts'], count: 3 }]))
  })

  it('are read when the pull request changes them too', async () => {
    const history = mainMovesOn()
    history.merge('main')
    const headSha = history.commit({ 'src/a.ts': `${file('a', 2)}${file('more')}` })
    const seen = await review({ ...history, headSha })
    expect(read(seen.sent[0]?.patch)).toEqual(['src/a.ts'])
    expect(seen.sent[0]?.patch).toContain('+export const more = 1')
  })

  it('are read when the merge keeps something else', async () => {
    const history = mainMovesOn()
    history.commit({ 'src/b.ts': file('b', 2) })
    const headSha = history.merge('main', { 'src/a.ts': file('a', 3) })
    expect(read((await review({ ...history, headSha })).sent[0]?.patch)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it.each([
    ['only brings `main` to another branch', {}, ['src/a.ts', 'src/moved.ts', 'src/new.ts']],
    ['also changes a file that a tool wrote', { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, ['pnpm-lock.yaml', 'src/a.ts', 'src/moved.ts', 'src/new.ts']],
  ])('are read when the pull request %s', async (_, own, files) => {
    const history = mainMovesOn()
    history.commit(own)
    const headSha = history.merge('main')
    const seen = await review({ ...history, headSha })
    expect(read(seen.sent[0]?.patch)).toEqual(files)
    expect(seen.sent[0]?.context).not.toHaveProperty('alreadyMerged')
    expect(seen.comment).not.toContain('already on `main`')
  })

  it('are read in a release from `main`', async () => {
    const history = createHistory(start)
    history.on('production')
    const baseSha = history.git('rev-parse', 'HEAD')
    history.on('main')
    const headSha = history.commit({ 'src/a.ts': file('a', 2), 'src/b.ts': file('b', 2) })
    expect(read((await review({ ...history, baseBranch: 'production', baseSha, headSha, defaultSha: headSha })).sent[0]?.patch)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('are read in a backport', async () => {
    const history = createHistory(start)
    history.on('release/1')
    const baseSha = history.commit({ 'src/c.ts': file('c', 2) })
    history.on('main')
    const defaultSha = history.commit({ 'src/a.ts': file('a', 2), 'src/b.ts': file('b', 2) })
    history.on('release/1')
    history.on('change')
    // The same content as on `main`, and `main` was not merged.
    const headSha = history.commit({ 'src/a.ts': file('a', 2), 'src/b.ts': file('b', 2), 'src/c.ts': file('c', 3) })
    expect(read((await review({ ...history, baseBranch: 'release/1', baseSha, headSha, defaultSha })).sent[0]?.patch)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
  })

  it('are read when the merge drops a fix of the base branch', async () => {
    const history = createHistory(start)
    history.on('release/1')
    const baseSha = history.commit({ 'src/a.ts': file('a', 9) })
    history.on('main')
    const defaultSha = history.commit({ 'src/a.ts': file('a', 2), 'src/b.ts': file('b', 2) })
    history.on('release/1')
    history.on('change')
    history.commit({ 'src/c.ts': file('c', 2) })
    const headSha = history.merge('main', { 'src/a.ts': file('a', 2) })
    const seen = await review({ ...history, baseBranch: 'release/1', baseSha, headSha, defaultSha })
    expect(read(seen.sent[0]?.patch)).toEqual(['src/a.ts', 'src/c.ts'])
    expect(seen.sent[0]?.context.alreadyMerged).toMatchObject({ files: ['src/b.ts'] })
  })

  it('are read when only the checkout calls them `main`, as in a fork', async () => {
    const history = mainMovesOn()
    const defaultSha = history.git('rev-parse', 'main~1')
    history.git('update-ref', 'refs/remotes/origin/main', 'main')
    history.commit({ 'src/b.ts': file('b', 2) })
    const headSha = history.merge('main')
    expect(read((await review({ ...history, headSha, defaultSha })).sent[0]?.patch)).toEqual(['src/a.ts', 'src/b.ts', 'src/moved.ts', 'src/new.ts'])
  })

  it('are read when GitHub does not say where the default branch is', async () => {
    const { defaultSha: _, ...history } = mainMovesOn()
    history.commit({ 'src/b.ts': file('b', 2) })
    const headSha = history.merge('main')
    expect(read((await review({ ...history, headSha })).sent[0]?.patch)).toEqual(['src/a.ts', 'src/b.ts', 'src/moved.ts', 'src/new.ts'])
  })
})

describe('the context file', () => {
  it.each([
    ['fits', 100],
    ['is longer than the preview', 130_000],
    ['is too large to read in full', 600_000],
  ])('holds no second copy of a diff that %s', async (_, size) => {
    const history = createHistory(start)
    const baseSha = history.git('rev-parse', 'HEAD')
    history.on('change')
    const part = `// marked line\n${'x'.repeat(99)}\n`.repeat(Math.ceil(size / 3 / 115))
    // A generated file comes first by name. When the diff is long, it goes last.
    const headSha = history.commit({ 'dist/a.js': file('built'), 'src/x.ts': part, 'src/y.ts': part, 'src/z.ts': part })
    const [sent] = (await review({ ...history, baseBranch: 'main', baseSha, headSha, defaultSha: baseSha })).sent
    expect(sent?.patch).toContain('marked line')
    expect(sent?.context).toMatchObject({ diffFile: '.pulld-diff.patch', diffStat: expect.stringContaining('src/z.ts') })
    expect(JSON.stringify(sent?.context)).not.toContain('marked line')
  })
})
