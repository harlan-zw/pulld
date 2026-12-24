/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions look like template strings. */
import type { QuestionId } from '../app/workflow-checker/check.ts'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { checkWorkflow } from '../app/workflow-checker/check.ts'
import { EXAMPLE } from '../app/workflow-checker/example.ts'
import { ACTION_VERSION, NOT_CHECKED, PLUGIN_COMMIT, SOURCES } from '../app/workflow-checker/facts.ts'
import { CASES, file, other, plugin, types } from './workflow-checker.cases.ts'

async function answersTo(text: string): Promise<string> {
  const report = await checkWorkflow(text)
  return report.status === 'checked' ? report.answers.map(({ truth }) => truth).join(' ') : report.status
}

async function check(text: string) {
  const report = await checkWorkflow(text)
  if (report.status !== 'checked')
    throw new Error(`Expected answers, got ${report.status}`)
  return report
}

async function textOf(text: string, id: QuestionId) {
  return (await check(text)).answers.find(answer => answer.id === id)!.text
}

describe.each(Object.entries(CASES))('%s', (_, cases) => {
  it.each(cases)('%s', async (_name, text, expected) => {
    expect(await answersTo(text)).toBe(expected)
  })
})

describe('perhaps names what it depends on', () => {
  it.each([
    ['a value', file({ job: 'if: vars.CLAUDE == \'on\'' }), '`vars.CLAUDE`'],
    ['two values', file({ job: 'if: vars.A == \'on\' && github.head_ref != \'x\'' }), '`vars.A` and `github.head_ref`'],
    ['a filter', file({ on: 'pull_request: { branches: ["{main,develop}"] }' }), 'the `branches` filter'],
    ['a filter for paths', file({ on: 'pull_request: { paths-ignore: ["**.md"] }' }), 'the `paths-ignore` filter'],
    ['another job', file({ job: 'needs: gate', jobs: other('gate', 'if: vars.ON') }), 'the job `gate`'],
    ['an environment', file({ job: 'environment: production' }), 'the environment of the job `review` (it can wait for a person)'],
    ['an environment two jobs back', file({ job: 'needs: mid', jobs: `${other('gate', 'environment: approval')}\n${other('mid', 'needs: gate')}` }), 'the environment of the job `gate`'],
    ['a prompt', file({ inputs: 'prompt: ${{ vars.PROMPT }}' }), 'the prompt (it is not in this file)'],
    ['a setting', file({ inputs: 'direct_prompt: Review' }), `the setting \`direct_prompt\` (${ACTION_VERSION} does not have it)`],
    ['a version', file({ uses: 'anthropics/claude-code-action@beta' }), 'the version `beta` (we have not read it)'],
  ])('%s', async (_, text, words) => {
    const answer = await textOf(text, 'opened')
    expect(answer).toMatch(/^Perhaps\. It depends on /)
    expect(answer).toContain(words)
  })
})

describe('the words of an answer', () => {
  it('names the branches', async () => {
    expect(await textOf(file({ on: 'pull_request: { branches: [main, "release/**"] }' }), 'opened')).toBe('Yes, for pull requests into `main` or `release/**`.')
  })

  it.each([
    [types('opened, ready_for_review'), 'Yes, when it opens.'],
    [types('ready_for_review, synchronize'), 'Yes, on a push.'],
    ['pull_request:', 'Yes, when it opens and on each push.'],
  ])('says when a draft gets a run with %s', async (on, text) => {
    expect(await textOf(file({ on }), 'draft')).toBe(text)
  })

  it('says what happens when a skipped draft becomes ready', async () => {
    const job = 'if: github.event.pull_request.draft == false'
    expect(await textOf(file({ job }), 'draft')).toBe('No. An `if` line keeps it from starting. Nothing starts when it becomes ready, either.')
    expect(await textOf(file({ on: types('opened, ready_for_review'), job }), 'draft')).toBe('No. An `if` line keeps it from starting. Claude runs when it becomes ready.')
  })

  it('says why nothing happens', async () => {
    expect(await textOf(file({ on: types('opened') }), 'pushed')).toBe('No. The file does not listen for a push (`synchronize`).')
    expect(await textOf(file({ inputs: '' }), 'opened')).toContain('no `prompt`')
    expect(await textOf(file({ permissions: '' }), 'opened')).toContain('no `id-token: write`')
    expect(await textOf(file({ on: `push:\n${types('opened')}` }), 'pushed')).toContain('does not accept the event `push`')
  })

  it('does not promise one review for each pull request', async () => {
    const { summary, answers } = await check(EXAMPLE)
    expect(answers.map(({ truth }) => truth)).toEqual(['yes', 'perhaps', 'no', 'yes'])
    expect(summary).toBe('Claude runs when a pull request opens. On a push, it depends.')
  })

  it('says in the headline that a review does not show up', async () => {
    expect((await check(file({ inputs: plugin({ comment: '' }) }))).summary).toBe('Claude runs when a pull request opens, and again on a push. The review does not show up.')
  })

  it('does not speak for a label or a fork', async () => {
    const report = await check(file({ on: 'pull_request_target: { types: [opened, synchronize, labeled] }', job: 'if: github.event.action == \'labeled\' && github.event.pull_request.head.repo.full_name != github.repository' }))
    expect(report.summary).toBe('Claude does not run when your team opens or changes a pull request.')
  })

  it('names the job when more than one runs Claude', async () => {
    const second = `docs:\n  runs-on: x\n  permissions: { id-token: write }\n  if: github.event.action == 'synchronize'\n  steps:\n    - uses: anthropics/claude-code-action@v1\n      with: { anthropic_api_key: "\${{ secrets.K }}", prompt: Update the docs }`
    const text = file({ job: 'if: github.event.action == \'opened\'', jobs: second })
    expect(await textOf(text, 'opened')).toBe('Yes. This is the job `review`.')
    expect(await textOf(text, 'pushed')).toBe('Yes. This is the job `docs`.')
  })
})

describe('files without an answer', () => {
  it('names the line that GitHub’s rules do not accept', async () => {
    expect(await checkWorkflow(file({ job: 'need: build' }))).toEqual({ status: 'refused', message: 'Unexpected value \'need\'', line: 8 })
    expect(await checkWorkflow(file({ job: 'if: secrets.T != \'\'' }))).toMatchObject({ status: 'refused', line: 8, message: expect.stringContaining('secrets') })
    expect(await checkWorkflow(file().replace('    runs-on', '\truns-on'))).toMatchObject({ status: 'refused', line: 6 })
  })

  it('names the events of a file that no pull request starts', async () => {
    expect(await checkWorkflow(file({ on: `issue_comment: { types: [created] }\n${types('labeled')}` }))).toEqual({ status: 'idle', events: ['`issue_comment`', '`pull_request` (`labeled`)'] })
  })

  it('names the files that could run Claude', async () => {
    expect(await checkWorkflow('on: pull_request\njobs:\n  review:\n    uses: acme/ci/.github/workflows/claude.yml@v1\n')).toEqual({ status: 'no-claude', files: ['acme/ci/.github/workflows/claude.yml@v1'] })
    expect(await checkWorkflow(file({ uses: './.github/actions/review' }))).toEqual({ status: 'no-claude', files: [] })
  })
})

describe('the corrected file', () => {
  async function correct(text: string) {
    const { correction } = await check(text)
    return correction && { ...correction, data: parse(correction.text), report: await check(correction.text) }
  }

  it('leaves a good file alone', async () => {
    expect((await check(EXAMPLE)).correction).toBeUndefined()
    expect((await check(file())).correction).toBeUndefined()
  })

  it('makes the plugin post its review', async () => {
    const fixed = await correct(file({ inputs: plugin({ comment: '', tool: '' }) }))
    expect(fixed?.changes).toHaveLength(2)
    expect(fixed?.report.answers.at(-1)).toMatchObject({ truth: 'yes' })
  })

  it.each([
    ['claude_args: --max-turns 5 --allowedTools "Read,Grep"'],
    ['claude_args: |\n  --allowedTools "Read,Grep"\n  --max-turns 5'],
    ['claude_args: \'--allowed-tools Read\''],
  ])('adds the tool to %s', async (tool) => {
    const fixed = await correct(file({ inputs: plugin({ tool }) }))
    expect(fixed?.data.jobs.review.steps[1].with.claude_args).toMatch(/mcp__github_inline_comment__create_inline_comment,"?Read/)
    expect(fixed?.report.answers.at(-1)).toMatchObject({ truth: 'yes' })
  })

  it.each([
    ['a list on one line', types('opened, synchronize')],
    ['a list on more lines', 'pull_request:\n  types:\n    - opened\n    - synchronize'],
    ['no types', 'pull_request:'],
    ['branches only', 'pull_request:\n  branches: [main]'],
  ])('starts when a draft is ready, with %s', async (_, on) => {
    const fixed = await correct(file({ on, job: 'if: github.event.pull_request.draft == false' }))
    expect(fixed?.data.on.pull_request.types).toContain('ready_for_review')
    expect(fixed?.report.answers.find(({ id }) => id === 'draft')?.text).toContain('Claude runs when it becomes ready')
  })

  it('starts when a draft is ready, from the short form of `on`', async () => {
    const fixed = await correct(file({ job: 'if: github.event.pull_request.draft == false' }).replace('on:\n  pull_request:', 'on: pull_request'))
    expect(fixed?.data.on.pull_request.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review'])
  })

  it.each([
    ['on one line', 'permissions: { contents: read }'],
    ['on more lines', 'permissions:\n  contents: read'],
    ['set to read', 'permissions: { contents: read, id-token: none }'],
    ['missing', ''],
  ])('lets Claude log in to GitHub, with permissions %s', async (_, permissions) => {
    const fixed = await correct(file({ permissions }))
    expect(fixed?.data.jobs.review.permissions).toMatchObject({ 'contents': 'read', 'id-token': 'write' })
    expect(fixed?.report.answers[0]).toMatchObject({ truth: 'yes' })
  })

  it('keeps every comment and every other line', async () => {
    const text = `# Our review\n${file({ permissions: 'permissions:\n  contents: read # only read' })}# the end\n`
    const fixed = await correct(text)
    expect(fixed?.text.split('\n').filter(line => !text.split('\n').includes(line))).toEqual(['      id-token: write'])
    expect(text.split('\n').every(line => fixed?.text.split('\n').includes(line))).toBe(true)
  })

  it('has nothing left to correct after one pass', async () => {
    for (const [, text] of Object.values(CASES).flat()) {
      const report = await checkWorkflow(text)
      const again = report.status === 'checked' && report.correction ? await checkWorkflow(report.correction.text) : undefined
      expect(again === undefined || (again.status === 'checked' && again.correction === undefined)).toBe(true)
    }
  })
})

describe('sources', () => {
  it('points to one version of Anthropic’s code', () => {
    for (const { href } of Object.values(SOURCES).filter(({ href }) => href.includes('github.com/anthropics')))
      expect(href).toMatch(/\/blob\/[\da-f]{40}\//)
    expect(SOURCES.plugin.href).toContain(PLUGIN_COMMIT)
  })

  it('says what the page does not check', () => {
    expect(NOT_CHECKED.map(({ topic }) => topic)).toEqual(['Pull requests from forks', 'Bots', 'Comments', 'Two runs at the same time', 'A pull request that changes this file'])
  })
})
