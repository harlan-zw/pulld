import type { CliDeps } from '../src/cli.ts'
import type { OnboardRepoResult } from '../src/onboard.ts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluatePostReviewGovernance } from '../src/action/router.ts'
import { runCli } from '../src/cli.ts'
import { findCostlyFiles } from '../src/costly-files.ts'
import { generateE2eeKeyPair } from '../src/crypto.ts'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { BUILTIN_REVIEW_POLICIES } from '../src/presets/policy.ts'
import { matchesGlob } from '../src/profile.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'

const balanced = { sensitivePaths: BUILTIN_REVIEW_POLICIES.balanced.mergeRisk.sensitivePaths }
const find = (...files: string[]) => findCostlyFiles(files, balanced).map(({ name, paths }) => [name, ...paths.map(path => path.glob)])

describe('which files look costly', () => {
  it('names a folder when the folder is about the subject, and else one file', () => {
    expect(find(
      'build/check-release-channel.ts',
      'db/migrate/20260101_create_users.rb',
      'scripts/release.ts',
      'src/index.ts',
      'src/middleware/basic-auth/index.ts',
      'src/payments/refund/index.ts',
      'src/payments/stripe.ts',
      'src/registry/ScriptPayPal.ts',
      'src/session/index.ts',
      'src/utils/crypto.ts',
      'src/utils/jwt/jwa.ts',
      'src/utils/jwt/jwt.ts',
    )).toEqual([
      ['Login and secrets', 'src/session/**', 'src/middleware/basic-auth/**', 'src/utils/jwt/**', 'src/utils/crypto.ts'],
      ['Payment', 'src/payments/**', 'src/registry/ScriptPayPal.ts'],
      ['Release', 'build/check-release-channel.ts', 'scripts/release.ts'],
      ['Database changes', 'db/migrate/**'],
    ])
  })

  it.each([
    ['tests', 'test/jwt.ts', 'src/jwt/jwt.test.ts', 'pkg/jwt_test.go', 'src/PaymentTest.php', 'e2e/checkout.ts'],
    ['docs, examples and fixtures', 'docs/jwt.ts', 'examples/stripe/index.ts', 'fixtures/session/index.ts', 'playground/oauth/main.ts'],
    ['translations', 'src/i18n/payment.ts', 'locales/en/checkout.ts'],
    ['screens, pictures and data', 'src/LoginForm.tsx', 'src/checkout.vue', 'public/stripe.js', 'src/stripe.svg', 'src/session.json', 'src/jwt.d.ts'],
    ['what Pulldemon marks already', 'src/auth/session.ts', 'src/oauth.ts', 'src/billing/invoice.ts', '.github/scripts/release.ts', 'src/migrations/session.ts'],
    ['names that only sound alike', 'src/token-bucket.ts', 'src/release-notes.ts', 'src/pages/release.ts', 'src/send-password-reset-email.ts', 'src/migrate.ts', 'src/author.ts'],
  ])('leaves out %s', (_what, ...files) => {
    expect(find(...files)).toEqual([])
  })

  it('leaves out what the repository marks itself', () => {
    const files = ['src/jwt/index.ts', 'src/stripe.ts', 'src/session.ts']
    expect(findCostlyFiles(files, { sensitivePaths: ['src/jwt/**'], protectedPaths: ['src/stripe.ts'] }))
      .toEqual([{ name: 'Login and secrets', paths: [{ glob: 'src/session.ts', files: [] }], left: 0 }])
  })

  it('keeps the list short and says how much it left out', () => {
    const [group] = findCostlyFiles(Array.from({ length: 30 }, (_, index) => `apps/a${index}/jwt.ts`), balanced)
    expect(group!.paths).toHaveLength(8)
    expect(group!.left).toBe(22)
  })
})

const cleanups: string[] = []
afterEach(async () => {
  for (const dir of cleanups.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function checkout(...files: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-costly-'))
  cleanups.push(dir)
  for (const file of files) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await writeFile(join(dir, file), '')
  }
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  return dir
}

const COSTLY = ['src/index.ts', 'src/utils/jwt/jwt.ts', 'src/stripe.ts', 'scripts/release.ts']
const MARKS = ['src/utils/jwt/**', 'src/stripe.ts', 'scripts/release.ts']
const TODAY = 'preset: balanced\n'
const QUESTION = 'Mark the costly files as sensitive? [Y/n] '

/** Runs setup in a folder. `answer` stands for a person at a terminal. */
async function setUp(dir: string, flags: string[] = [], { answer, ...deps }: CliDeps & { answer?: string | undefined | (() => never) } = {}) {
  const out: string[] = []
  const errors: string[] = []
  const questions: string[] = []
  const calls: string[] = []
  const code = await runCli(['onboard', 'alice/demo', '--relay-url', 'https://relay.example.com', '--dir', dir, ...flags], {
    env: { XDG_CONFIG_HOME: dir },
    isTerminal: true,
    stdout: chunk => out.push(chunk),
    stderr: chunk => errors.push(chunk),
    ask: async (question) => {
      questions.push(question)
      return typeof answer === 'function' ? answer() : answer
    },
    exec: async (_, args) => {
      if (['variable', 'secret'].includes(args[0]!))
        calls.push(args[0]!)
      return { exitCode: 0, stdout: '', stderr: '' }
    },
    ...deps,
  })
  const config = join(dir, '.pulld.yaml')
  return { code, text: out.join(''), error: errors.join(''), questions, calls, config: existsSync(config) ? await readFile(config, 'utf8') : undefined }
}

function marksIn(yaml: string): string[] {
  const parsed = parseRepoPulldConfigYaml(yaml)
  if (parsed._tag === 'Err')
    throw new Error(parsed.error.message)
  return parsed.value.policy.mergeRisk.sensitivePaths.filter(path => !balanced.sensitivePaths.includes(path))
}

/** The lines that setup prints for a person to copy. */
const printedLines = (text: string) => text.slice(text.indexOf('mergeRisk:')).split('\n\n')[0]!

function nobody(): never {
  throw new Error('Setup waits for a person.')
}

describe('setup and costly files', () => {
  it('shows the files, asks once, and writes the marks after a yes', async () => {
    const dir = await checkout(...COSTLY)
    const { code, text, questions, config } = await setUp(dir, [], { answer: 'y' })
    expect(code).toBe(0)
    expect(questions).toEqual([QUESTION])
    for (const shown of ['Login and secrets', 'src/utils/jwt/** (jwt.ts)', 'Payment', 'src/stripe.ts', 'Release', 'scripts/release.ts'])
      expect(text).toContain(shown)
    expect(config!.startsWith(TODAY)).toBe(true)
    expect(marksIn(config!)).toEqual(MARKS)
  })

  it('keeps its promise: a change to a marked file is not ready, and does not merge by itself', async () => {
    const { config } = await setUp(await checkout(...COSTLY), [], { answer: 'yes' })
    const files = ['src/utils/jwt/jwt.ts', 'test/jwt.test.ts'].map(path => ({ path, status: 'modified' as const, additions: 1, deletions: 1, previousFilename: null }))
    const review = (yaml: string) => {
      const repoConfig = parseRepoPulldConfigYaml(`${yaml}autoMerge: true\n`)
      if (repoConfig._tag === 'Err')
        throw new Error(repoConfig.error.message)
      const { autoMergeAllowed, riskFlag } = evaluatePostReviewGovernance({
        postReview: { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'Fine.', comments: [], findings: [], worth: 3 },
        floor: evaluateMergeRiskFloor(files, repoConfig.value.policy.mergeRisk),
        trustTier: 'trusted',
        dismissedFingerprints: new Set(),
        repoConfig: repoConfig.value,
        ciStatus: 'passed',
      })
      return { autoMergeAllowed, asksPerson: riskFlag !== undefined }
    }
    expect(review(TODAY)).toEqual({ autoMergeAllowed: true, asksPerson: false })
    expect(review(config!)).toEqual({ autoMergeAllowed: false, asksPerson: true })
  })

  it('shows two real names of a folder and counts the rest', async () => {
    const { text } = await setUp(await checkout(...['a', 'b', 'c', 'd'].map(name => `src/jwt/${name}.ts`)), ['--dry-run'])
    expect(text).toContain('src/jwt/** (a.ts, b.ts and 2 more)')
  })

  it('takes Enter for the careful answer, which is yes', async () => {
    expect(marksIn((await setUp(await checkout(...COSTLY), [], { answer: '' })).config!)).toEqual(MARKS)
  })

  it.each(['n', 'no', 'maybe'])('leaves the file as it is today after the answer "%s"', async (answer) => {
    const dir = await checkout(...COSTLY)
    const { code, questions, config } = await setUp(dir, [], { answer })
    expect([code, questions.length, config]).toEqual([0, 1, TODAY])
  })

  it('changes nothing when the person stops the program at the question', async () => {
    const dir = await checkout(...COSTLY)
    const { code, calls, config } = await setUp(dir, [], { answer: undefined })
    expect([code, calls, config]).toEqual([130, [], undefined])
  })

  it.each<[string, string[], CliDeps]>([
    ['without a terminal', [], { isTerminal: false }],
    ['in CI', [], { env: { CI: 'true' } }],
    ['with --json', ['--json'], {}],
  ])('never waits %s, and writes the file of today', async (_when, flags, deps) => {
    const dir = await checkout(...COSTLY)
    const { code, text, config } = await setUp(dir, flags, { answer: nobody, ...deps })
    expect([code, config]).toEqual([0, TODAY])
    if (!flags.includes('--json'))
      expect(marksIn(`${TODAY}${printedLines(text)}`)).toEqual(MARKS)
  })

  it('shows the files in a preview, and plans the file of today', async () => {
    const dir = await checkout(...COSTLY)
    const { code, text, config } = await setUp(dir, ['--dry-run'], { answer: nobody })
    expect([code, config]).toEqual([0, undefined])
    expect(text).toContain('src/utils/jwt/** (jwt.ts)')
    expect(text).toContain('--mark-sensitive')

    const plan = JSON.parse((await setUp(dir, ['--dry-run', '--json'], { answer: nobody })).text) as OnboardRepoResult
    expect(plan.plannedFiles.find(file => file.relativePath === '.pulld.yaml')!.content).toBe(TODAY)
    expect(plan.costlyFiles).toMatchObject({ _tag: 'Found', groups: [{ name: 'Login and secrets' }, { name: 'Payment' }, { name: 'Release' }] })
  })

  it('takes --mark-sensitive for a clear yes', async () => {
    const dir = await checkout(...COSTLY)
    const { code, config } = await setUp(dir, ['--mark-sensitive'], { answer: nobody, isTerminal: false })
    expect(code).toBe(0)
    expect(marksIn(config!)).toEqual(MARKS)
  })

  it.each([[[]], [['--mark-sensitive']]])('never changes a .pulld.yaml that is there already, with flags %j', async (flags) => {
    const dir = await checkout(...COSTLY)
    const own = 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/stripe.ts]\n'
    await writeFile(join(dir, '.pulld.yaml'), own)
    const { code, text, config } = await setUp(dir, flags, { answer: nobody })
    expect([code, config]).toEqual([0, own])
    expect(marksIn(printedLines(text))).toEqual(['src/utils/jwt/**', 'scripts/release.ts'])
  })

  it('uses the rules of the chosen preset', async () => {
    const dir = await checkout('src/billing/plan.ts')
    expect((await setUp(dir, ['--dry-run'])).text).not.toContain('src/billing/**')
    expect((await setUp(dir, ['--dry-run', '--preset', 'rapid'])).text).toContain('src/billing/** (plan.ts)')
  })

  it('writes names of strangers so that they stay plain text and still match', async () => {
    const strange = [
      'src/\u001B[2Jwipe/stripe.ts',
      'src/line\nmergeRisk: off/stripe.ts',
      'src/it\'s # not: "yaml"/stripe.ts',
      'src/‮right/stripe.ts',
      'src/a*b/stripe.ts',
      '@scope/stripe.ts',
      ' space/stripe.ts',
    ]
    const dir = await checkout(...strange)
    const { text, config } = await setUp(dir, [], { answer: 'y' })
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F‮]/)
    const marks = marksIn(config!)
    expect(marks).toHaveLength(strange.length)
    for (const file of strange)
      expect(marks.some(mark => matchesGlob(file, mark)), JSON.stringify(file)).toBe(true)
  })

  it('says so when it finds nothing or cannot look', async () => {
    const plain = await setUp(await checkout('src/index.ts'), [], { answer: nobody })
    expect([plain.code, plain.config]).toEqual([0, TODAY])
    expect(plain.text).toMatch(/costly files: none/i)

    const folder = await mkdtemp(join(tmpdir(), 'pulld-costly-plain-'))
    cleanups.push(folder)
    const unread = await setUp(folder, [], { answer: nobody })
    expect([unread.code, unread.config]).toEqual([0, TODAY])
    expect(unread.text).toMatch(/costly files: not checked/i)
  })

  it('refuses --mark-sensitive before any change when it cannot mark', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'pulld-costly-plain-'))
    cleanups.push(folder)
    for (const flags of [['--mark-sensitive'], ['--mark-sensitive', '--vars-only']]) {
      const { code, calls, error } = await setUp(folder, flags, { answer: nobody })
      expect([code, calls]).toEqual([1, []])
      expect(error).not.toBe('')
    }
    expect(await runCli(['onboard', 'alice/demo', '--relay-url', 'https://relay.example.com', '--mark-sensitive'], { env: {}, stdout: () => {}, stderr: () => {}, exec: nobody })).toBe(1)
  })

  describe('with --review-only', () => {
    const flags = ['--review-only', '--public-key', generateE2eeKeyPair().publicKey]

    it('never asks, writes only the workflow, and prints the lines to add', async () => {
      const dir = await checkout(...COSTLY)
      const { code, text, config } = await setUp(dir, flags, { answer: nobody })
      expect([code, config]).toEqual([0, undefined])
      expect(existsSync(join(dir, '.github/workflows/pulld.yml'))).toBe(true)
      expect(marksIn(printedLines(text))).toEqual(MARKS)
    })

    it('refuses --mark-sensitive, because it writes no .pulld.yaml', async () => {
      const dir = await checkout(...COSTLY)
      const { code, calls, error } = await setUp(dir, [...flags, '--mark-sensitive'], { answer: nobody })
      expect([code, calls]).toEqual([1, []])
      expect(error).toContain('.pulld.yaml')
    })
  })
})
