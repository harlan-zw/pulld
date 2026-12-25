import type { PullRequestFile } from '../src/presets/merge-risk.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { reviewForRevision } from '../src/action/review-status.ts'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { loadEffectiveRepoPulldConfigFromReader, parseRepoPulldConfigYaml } from '../src/repo-policy.ts'
import { readFinishedReview, readReviewResult } from '../src/review-format.ts'
import { changesOnlyDocs } from '../src/skip-review.ts'
import { ok } from '../src/types.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'
import { HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const OLD = '1'.repeat(40)
const AT = `[\`${HEAD.slice(0, 7)}\`](https://github.com/acme/app/commit/${HEAD})`
const policy = 'preset: balanced\ngate:\n  skipProseOnly: true\n'

const run = (scenario: Partial<Scenario> = {}) => reviewPullRequest({ jobs: [reviewed([])], path: 'docs/guide.md', policy, ...scenario })

function onlyDocs(paths: string[], yaml = policy, more: Partial<PullRequestFile> = {}): boolean {
  const config = parseRepoPulldConfigYaml(yaml)
  if (config._tag === 'Err')
    throw new Error(config.error.message)
  const files = paths.map(path => ({ path, status: 'modified' as const, additions: 1, deletions: 1, previousFilename: null, ...more }))
  return changesOnlyDocs(files, evaluateMergeRiskFloor(files, config.value.policy.mergeRisk, { extraProtectedPaths: config.value.protectedPaths ?? [] }))
}

describe('a change that people alone read', () => {
  it.each([['README.md'], ['docs/guide.md', 'content/blog/post.md'], ['LICENSE'], ['CHANGELOG.md']])('is %s', (...paths) => {
    expect(onlyDocs(paths)).toBe(true)
  })

  it.each([
    ['AGENTS.md'],
    ['packages/web/CLAUDE.md'],
    ['REVIEW.md'],
    ['VISION.md'],
    ['GLOSSARY.md'],
    ['COPY.md'],
    ['DESIGN.md'],
    ['skills/lab/SKILL.md'],
    ['skills/lab/references/form.md'],
    ['src/prompts/review.md'],
    ['.github/pull_request_template.md'],
    ['.claude/commands/ship.md'],
    ['docs/auth/login.md'],
    ['public/robots.txt'],
    ['requirements.txt'],
    ['docs/page.mdx'],
    ['docs/guide.md', 'src/a.ts'],
    ['docs/guide.md', 'pnpm-lock.yaml'],
  ])('is never %s', (...paths) => {
    expect(onlyDocs(paths)).toBe(false)
  })

  it('counts files that the settings ignore, mark or protect', () => {
    expect(onlyDocs(['docs/guide.md', 'dist/a.js'], `${policy}ignorePaths: ['dist/**']\n`)).toBe(false)
    expect(onlyDocs(['docs/fees.md'], `${policy}sensitivePaths: [docs/fees.md]\n`)).toBe(false)
    expect(onlyDocs(['docs/fees.md'], `${policy}protectedPaths: ['docs/**']\n`)).toBe(false)
  })

  it('looks at the old name of a file too', () => {
    expect(onlyDocs(['docs/a.md'], policy, { status: 'renamed', previousFilename: 'src/a.ts' })).toBe(false)
    expect(onlyDocs(['docs/a.md'], policy, { status: 'renamed', previousFilename: 'docs/b.md' })).toBe(true)
  })
})

describe('gate.skipProseOnly', () => {
  const read = (yaml: string) => {
    const config = parseRepoPulldConfigYaml(yaml)
    return config._tag === 'Ok' ? config.value.skipProseOnly : config.error.message
  }

  it('is off until somebody turns it on', () => {
    expect(read('preset: balanced\n')).toBeUndefined()
    expect(read('gate:\n  enabled: true\n')).toBeUndefined()
    expect(read(policy)).toBe(true)
    expect(read('gate:\n  enabled: false\n  skipProseOnly: true\n')).toBe(false)
    expect(read('gate:\n  skipProseOnly: yes please\n')).toBe('gate.enabled and gate.skipProseOnly must be booleans.')
  })

  it.each([
    ['the root file alone', { '.pulld.yaml': policy }, true],
    ['one folder that turns it off', { '.pulld.yaml': policy, 'docs/legal/.pulld.yaml': 'gate:\n  skipProseOnly: false\n' }, false],
    ['one folder that turns it on', { 'docs/legal/.pulld.yaml': policy }, false],
    ['a folder below one that turned it off', { '.pulld.yaml': 'gate:\n  skipProseOnly: false\n', 'docs/legal/.pulld.yaml': policy, 'docs/.pulld.yaml': policy }, false],
  ])('follows %s', async (_name, files: Record<string, string>, expected) => {
    const config = await loadEffectiveRepoPulldConfigFromReader(['docs/legal/terms.md', 'docs/guide.md'], async path => ok(files[path] ?? null))
    expect(config._tag === 'Ok' && config.value.skipProseOnly === true).toBe(expected)
  })
})

describe('a pull request that changes only documentation', () => {
  it('starts no reviewer, and says so in plain words', async () => {
    const seen = await run()
    expect(seen).toMatchObject({ started: 0, check: 'neutral', jobFails: false, labels: [], autoMerge: false, newComments: 1 })
    expect(seen.comment.split('\n').filter(line => !line.startsWith('<')).join('\n').trim()).toBe([
      '⚪ **Not reviewed. Only documentation changed.**',
      '',
      `Nobody reviewed ${AT}. This will not block your merge.`,
      '',
      'To get a review, run the check `pulld / review` again.',
    ].join('\n'))
    expect(lintReviewText(seen.comment, 'comment')).toEqual([])
    expect(seen.checkText).toContain('Not reviewed. Only documentation changed.')
    expect(seen.checkText).not.toMatch(/\bready\b|no problems/i)
    expect(readReviewResult(seen.comment)).toEqual({ result: 'skipped', skippedCommit: HEAD, skippedFor: 'docs', problems: [] })
    expect(reviewForRevision(seen.comment, { headSha: HEAD, base: 'main', baseSha: OLD })).toBe('skipped, because only documentation changed')
    expect(seen.outputs).toMatchObject({ 'review-status': 'skipped', 'review-reason': 'only_docs', 'review-retryable': 'false', 'review-verdict': '' })
  })

  it.each([
    ['the setting is off', { policy: 'preset: balanced\n' }],
    ['the settings cannot be read', { policy: 'preset: 7\ngate:\n  skipProseOnly: true\n' }],
    ['a rule file changes', { path: 'AGENTS.md' }],
    ['code changes', { path: 'src/a.ts' }],
    ['it may merge by itself', { wantsAutoMerge: true }],
  ])('gets a review when %s', async (_name, scenario) => {
    expect((await run(scenario)).started).toBeGreaterThan(0)
  })

  it.each(['command', 'label', 'button', 'restart'] as const)('gets a review when a person asks with a %s', async (askedBy) => {
    const skipped = await run()
    const seen = await run({ askedBy, earlier: { commit: OLD, blocks: false }, edit: () => skipped.comment })
    expect(seen).toMatchObject({ started: 1, newComments: 0 })
    expect(readReviewResult(seen.comment)).toMatchObject({ result: 'ready' })
  })

  it('changes the same comment after another push, and takes away the label of an older review', async () => {
    const seen = await run({ earlier: { commit: OLD, blocks: false }, label: 'pulld:ready' })
    expect(seen).toMatchObject({ started: 0, newComments: 0, check: 'neutral', labels: [] })
    expect(readFinishedReview(seen.comment)?.result).toBe('ready')
  })

  it('leaves the result of a commit that has a review already', async () => {
    const seen = await run({ earlier: { commit: HEAD, blocks: false } })
    expect(seen).toMatchObject({ started: 0, newComments: 0 })
    expect(readReviewResult(seen.comment)?.result).toBe('ready')
  })

  it('warns once about a setting that nobody reads, and reviews anyway', async () => {
    const seen = await run({ path: 'src/a.ts', policy: `${TWO_PASSES}gate:\n  directionMode: live\n` })
    expect(seen).toMatchObject({ started: 2, jobFails: false })
    expect(seen.logged.filter(line => line.includes('does not know'))).toEqual(['[pulld] system: Warning: Pulldemon does not know this setting in .pulld.yaml, so it does nothing: gate.directionMode.'])
  })

  it('gets a review while an earlier problem is open', async () => {
    expect((await run({ earlier: { commit: OLD, blocks: true } })).started).toBe(1)
  })

  it.each([
    ['its own', { login: 'pulld-bot[bot]', type: 'Bot' }, false, 'neutral'],
    ['a person\'s', { login: 'teammate', type: 'User' }, true, 'neutral'],
    ['another bot\'s', { login: 'renovate[bot]', type: 'Bot' }, true, 'failure'],
  ])('turns off only its own auto-merge: %s', async (_name, autoMergeBy, autoMerge, check) => {
    const seen = await run({ autoMergeBy })
    expect(seen).toMatchObject({ started: 0, autoMerge, check })
    expect(seen.comment.includes('Auto-merge may still be on.')).toBe(check === 'failure')
  })
})
