import type { CliDeps } from '../src/cli.ts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { generateE2eeKeyPair } from '../src/crypto.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'

const TODAY = 'preset: balanced\n'
const DAY = 86_400_000
const NEWEST = Date.parse('2026-12-24T12:00:00Z')
const iso = (at: number) => new Date(at).toISOString()

type State = 'green' | 'red' | 'unfinished' | 'cancelled' | 'skipped' | 'later'
interface FakeMerge {
  by?: string | null
  author?: string
  approvedBy?: string
  autoMerge?: boolean
  checks?: Record<string, State>
}

/** One merged pull request, as `gh pr list --json` prints it. `age` counts from the newest merge, in days. */
function pull({ by = 'ann', author = 'ann', approvedBy, autoMerge, checks = { test: 'green' } }: FakeMerge, age: number) {
  const at = NEWEST - age * DAY
  return {
    number: 1000 - age,
    createdAt: iso(at - 25 * 60_000),
    mergedAt: iso(at),
    author: { login: author, is_bot: author.startsWith('app/') },
    mergedBy: by && { login: by, is_bot: by.startsWith('app/') },
    autoMergeRequest: autoMerge ? { enabledAt: iso(at) } : null,
    reviews: approvedBy ? [{ state: 'APPROVED', author: { login: 'bob' }, authorAssociation: approvedBy, submittedAt: iso(at - 1000) }] : [],
    statusCheckRollup: Object.entries(checks).map(([name, state], index) => index % 2 === 0
      ? {
          __typename: 'CheckRun',
          name,
          workflowName: 'CI',
          status: 'COMPLETED',
          startedAt: iso(state === 'later' ? at + 1000 : at - 9000),
          completedAt: iso(state === 'unfinished' || state === 'later' ? at + 5000 : at - 5000),
          conclusion: state === 'red' ? 'FAILURE' : state === 'cancelled' ? 'CANCELLED' : state === 'skipped' ? 'SKIPPED' : 'SUCCESS',
        }
      : { __typename: 'StatusContext', context: name, startedAt: iso(state === 'later' ? at + 1000 : at - 9000), state: state === 'red' ? 'FAILURE' : state === 'unfinished' ? 'PENDING' : 'SUCCESS' }),
  }
}

function many(count: number, merge: FakeMerge | ((index: number) => FakeMerge) = {}) {
  return Array.from({ length: count }, (_, index) => pull(typeof merge === 'function' ? merge(index) : merge, index))
}

interface GitHub {
  merges?: ReturnType<typeof pull>[]
  /** Names of checks that GitHub requires. */
  required?: string[]
  approvals?: number
  /** What `gh` prints when it fails. */
  fails?: string
}

const folders: string[] = []
afterEach(async () => {
  for (const dir of folders.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function checkout(...files: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-habits-'))
  folders.push(dir)
  for (const file of files)
    await writeFile(join(dir, file), '')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  return dir
}

/** Runs setup against a fake `gh`. `answers` are the keys that a person types, one for each question. */
async function setUp({ merges = many(60), required = [], approvals, fails }: GitHub, { answers = [], flags = [], dir, ...deps }: CliDeps & { answers?: (string | undefined)[], flags?: string[], dir?: string } = {}) {
  const folder = dir ?? await checkout()
  const out: string[] = []
  const errors: string[] = []
  const questions: string[] = []
  const reads: string[] = []
  const writes: string[] = []
  const code = await runCli(['onboard', 'acme/app', '--relay-url', 'https://relay.example.com', '--dir', folder, ...flags], {
    env: { XDG_CONFIG_HOME: folder },
    isTerminal: true,
    stdout: chunk => out.push(chunk),
    stderr: chunk => errors.push(chunk),
    ask: async (question) => {
      questions.push(question)
      if (questions.length > answers.length)
        throw new Error(`Setup waits for a person: ${question}`)
      return answers[questions.length - 1]
    },
    exec: async (_, args) => {
      const line = args.join(' ')
      if (args[0] === 'variable') {
        writes.push(line)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      reads.push(line)
      if (fails)
        return { exitCode: 1, stdout: '', stderr: fails }
      const since = /merged:>=(\S+)/.exec(line)?.[1]
      const answer = args[0] === 'repo'
        ? { defaultBranchRef: { name: 'main' } }
        : args[0] === 'pr'
          ? merges.filter(merge => !since || Date.parse(merge.mergedAt) >= Date.parse(since))
          : line.includes('/rules/')
            ? [
                ...(required.length > 0 ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.map(context => ({ context })) } }] : []),
                ...(approvals ? [{ type: 'pull_request', parameters: { required_approving_review_count: approvals } }] : []),
              ]
            : { protection: {} }
      return { exitCode: 0, stdout: JSON.stringify(answer), stderr: '' }
    },
    ...deps,
  })
  const config = join(folder, '.pulld.yaml')
  return { code, text: out.join(''), error: errors.join(''), questions: questions.map(question => question.replace(/ \[.*/, '')), prompts: questions, reads, writes, config: existsSync(config) ? await readFile(config, 'utf8') : undefined }
}

function settings(yaml: string | undefined) {
  const parsed = parseRepoPulldConfigYaml(yaml ?? '')
  if (parsed._tag === 'Err')
    throw new Error(parsed.error.message)
  return { autoMerge: parsed.value.autoMerge, optionalChecks: parsed.value.optionalChecks }
}

const waits = (state: State) => (index: number): FakeMerge => ({ checks: { test: 'green', mac: index % 5 === 0 ? 'green' : state } })

describe('what setup says about the merges', () => {
  it('counts, with dates, and names the difference between the rule and the habit', async () => {
    const { text } = await setUp({ approvals: 1, merges: many(60, index => index < 40 ? { author: 'zoe', approvedBy: 'MEMBER' } : {}) }, { answers: ['n'] })
    expect(text).toContain('How you merge, from 2026-10-26 to 2026-12-24:\n  - 60 merges in 59 days. Half of them came within 25 minutes of the opening.')
    expect(text).toContain('GitHub requires no check. "test" was green at 60 of 60.')
    expect(text).toContain('GitHub asks for 1 approval. A member approved 40 of 40 pull requests by other people, and 0 of 20 by the person who merged.')
    expect(text).not.toMatch(/ann merged|Auto-merge/)
  })

  it('names the person who merges the most only when there are more', async () => {
    const { text } = await setUp({ merges: many(60, index => ({ by: index % 4 === 0 ? 'bob' : 'ann' })) })
    expect(text).toContain('ann merged 45 of 60, the most of 2 people.')
  })

  it('says how often the required checks had passed', async () => {
    const { text } = await setUp({ required: ['test', 'lint'], merges: many(60, index => ({ checks: { test: 'green', lint: index < 6 ? 'red' : 'skipped' } })) }, { answers: ['n'] })
    expect(text).toContain('GitHub requires 2 checks. All of them had passed at 54 of 60.')
  })

  it('shows at most five facts', async () => {
    const { text } = await setUp({ approvals: 1, required: ['test'], merges: many(60, index => ({ author: 'zoe', approvedBy: 'OWNER', ...waits('red')(index) })) }, { answers: ['n', 'n'] })
    expect(text.match(/^ {2}- /gm)!.length).toBeLessThanOrEqual(5)
  })

  it('counts only people who may merge, and approvals of members', async () => {
    const { text } = await setUp({ merges: many(60, index => ({ by: index % 2 === 0 ? 'ann' : 'app/merge-queue', author: 'zoe', approvedBy: index % 4 === 0 ? 'NONE' : 'CONTRIBUTOR' })) }, { answers: ['n'] })
    expect(text).toContain('30 merges in 58 days.')
    expect(text).toContain('A member approved 0 of 30 pull requests by other people.')
  })

  it.each<[string, (index: number) => FakeMerge]>([
    ['a check that turned red lately', index => ({ checks: { test: index < 5 ? 'red' : 'green' } })],
    ['a check that is mostly green', index => ({ checks: { test: index % 5 === 0 ? 'red' : 'green' } })],
    ['approvals that stopped', index => ({ author: 'zoe', checks: {}, ...(index >= 5 ? { approvedBy: 'MEMBER' } : {}) })],
  ])('leaves out %s', async (_, merge) => {
    const { text } = await setUp({ merges: many(60, merge) }, { answers: ['n'] })
    expect(text).not.toMatch(/was green at|A member approved/)
  })

  it('leaves out our own checks, and a run that started after the merge', async () => {
    const { text } = await setUp({ merges: many(60, { checks: { 'pulld / review': 'green', 'after': 'later' } }) }, { answers: ['n'] })
    expect(text).not.toMatch(/pulld \/ review|"after"/)
  })

  it('reads the true newest merges with few requests', async () => {
    const { reads, writes } = await setUp({ merges: many(200) }, { answers: ['n'] })
    expect(reads.length).toBeLessThanOrEqual(6)
    expect(writes).toHaveLength(1)
    const details = reads.find(line => line.includes('statusCheckRollup'))
    expect(details).toContain(`merged:>=${iso(NEWEST - 59 * DAY)}`)
  })
})

describe('what setup asks', () => {
  it('asks nothing when there is nothing to decide', async () => {
    const seen = await setUp({})
    expect([seen.questions, seen.config]).toEqual([[], TODAY])
    expect(seen.text).toContain('60 merges in 59 days.')
  })

  it('never offers to turn auto-merge on', async () => {
    const seen = await setUp({ merges: many(60, { autoMerge: true }) })
    expect([seen.questions, seen.config]).toEqual([[], TODAY])
    expect(seen.text).toContain('Auto-merge was on at 60.')
  })

  it.each(['red', 'unfinished'] as const)('stops waiting for a check only after a clear yes, when it is often %s', async (state) => {
    const github = { merges: many(60, waits(state)) }
    const seen = await setUp(github, { answers: [''] })
    expect(seen.text).toContain(`"mac" ${state === 'red' ? 'was red' : 'had not finished'} at 48 of 60, and at 8 of the newest 10.`)
    expect(seen.prompts[0]).toMatch(/^Stop waiting for "mac"\? .*\[y\/N\] $/)
    expect(settings(seen.config)).toEqual({ autoMerge: undefined, optionalChecks: undefined })
    expect(settings((await setUp(github, { answers: ['y'] })).config)).toEqual({ autoMerge: undefined, optionalChecks: ['mac'] })
  })

  it('never calls a cancelled check red', async () => {
    const { text } = await setUp({ merges: many(60, index => ({ checks: { mac: index % 5 === 0 ? 'green' : 'cancelled' } })) }, { answers: ['n', 'n'] })
    expect(text).toContain('"mac" had not finished at 48 of 60')
  })

  it.each<[string, GitHub]>([
    ['GitHub requires it', { required: ['mac'], merges: many(60, waits('red')) }],
    ['it is green in the newest merges', { merges: many(60, index => ({ checks: { test: 'green', mac: index < 8 ? 'green' : 'red' } })) }],
    ['it ran only a few times', { merges: many(60, index => ({ checks: { test: 'green', ...(index < 15 ? { mac: 'red' } : {}) } })) }],
  ])('does not offer to stop waiting when %s', async (_, github) => {
    expect((await setUp(github, { answers: ['n'] })).questions).toEqual([])
  })

  it('asks about costly files on the same screen, after everything is shown', async () => {
    const seen = await setUp({ merges: many(60, waits('red')) }, { answers: ['y', 'y'], dir: await checkout('stripe.ts') })
    expect(seen.questions).toEqual([expect.stringMatching(/^Stop waiting for "mac"/), expect.stringMatching(/^Mark the costly files/)])
    expect(seen.text.indexOf('60 merges in')).toBeLessThan(seen.text.indexOf('stripe.ts'))
    expect(settings(seen.config)).toEqual({ autoMerge: undefined, optionalChecks: ['mac'] })
    expect(seen.config).toContain('- \'stripe.ts\'')
  })

  it('changes nothing when the person stops at any question', async () => {
    for (const answers of [[undefined], ['y', undefined]]) {
      const seen = await setUp({ merges: many(60, waits('red')) }, { answers, dir: await checkout('stripe.ts') })
      expect([seen.code, seen.writes, seen.config]).toEqual([130, [], undefined])
    }
  })

  it('writes names of strangers as plain text, and never offers one that hides something', async () => {
    const name = 'it\'s: "a" # check'
    const seen = await setUp({ merges: many(60, index => ({ checks: { test: 'green', [name]: index % 5 === 0 ? 'green' : 'red' } })) }, { answers: ['y'] })
    expect(settings(seen.config).optionalChecks).toEqual([name])

    const hidden = await setUp({ merges: many(60, index => ({ by: index % 4 === 0 ? 'bob' : 'a\u001B[2Jnn', checks: { 'x\u001B[2J\n‮mac': 'red', 'test': 'green' } })) }, { answers: ['n'] })
    // eslint-disable-next-line no-control-regex
    expect(hidden.text).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F‮]/)
  })
})

describe('when setup cannot read or ask', () => {
  it.each<[string, GitHub, Parameters<typeof setUp>[1], RegExp]>([
    ['there are few merges', { merges: many(19) }, {}, /not read\. .*19 merges.*20/],
    ['GitHub says no', { fails: 'gh: Not Found (HTTP 404)' }, {}, /not read\. .*Not Found/],
    ['GitHub has a limit', { fails: 'API rate limit exceeded' }, {}, /not read\. .*rate limit/],
    ['nobody is at a terminal', {}, { isTerminal: false }, /not read\. /],
    ['it runs in CI', {}, { env: { CI: 'true' } }, /not read\. /],
    ['it is a preview', {}, { flags: ['--dry-run'] }, /not read\. .*preview/],
  ])('goes on and says it in one line when %s', async (_, github, options, line) => {
    const seen = await setUp(github, options)
    expect([seen.code, seen.questions, seen.config]).toEqual([0, [], options?.flags ? undefined : TODAY])
    expect(seen.text.split('\n').filter(text => text.startsWith('Merge habits:'))).toEqual([expect.stringMatching(line)])
  })

  it('asks GitHub nothing when nobody can answer', async () => {
    for (const options of [{ isTerminal: false }, { flags: ['--dry-run'] }, { flags: ['--json'] }])
      expect((await setUp({}, options)).reads).toEqual([])
  })

  it('goes on when gh is missing or its answer makes no sense', async () => {
    for (const exec of [async () => ({ exitCode: 0, stdout: '[{', stderr: '' }), async (_: string, args: readonly string[]) => {
      if (args[0] === 'variable')
        return { exitCode: 0, stdout: '', stderr: '' }
      throw new Error('spawn gh ENOENT')
    }]) {
      const seen = await setUp({}, { exec })
      expect([seen.code, seen.config]).toEqual([0, TODAY])
      expect(seen.text).toMatch(/^Merge habits: not read\. /m)
    }
  })

  it('never changes a .pulld.yaml that is there, and prints only what it does not say yet', async () => {
    const dir = await checkout()
    const own = 'preset: strict\nautoMerge: true\n'
    await writeFile(join(dir, '.pulld.yaml'), own)
    const seen = await setUp({ merges: many(60, waits('red')) }, { dir })
    expect([seen.code, seen.questions, seen.config]).toEqual([0, [], own])
    expect(seen.text).toContain('optionalChecks:\n  - \'mac\'')
    expect(seen.text).not.toContain('autoMerge: false')
  })

  it('shows the facts with --review-only, and asks and offers nothing', async () => {
    const dir = await checkout()
    const seen = await setUp({ merges: many(60, waits('red')) }, { dir, flags: ['--review-only', '--public-key', generateE2eeKeyPair().publicKey] })
    expect([seen.code, seen.questions, seen.config]).toEqual([0, [], undefined])
    expect(seen.text).toContain('60 merges in 59 days.')
    expect(seen.text).not.toMatch(/optionalChecks|autoMerge:/)
  })
})
