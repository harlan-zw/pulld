/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions look like template strings. */
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { checkWorkflow } from '../app/workflow-checker/check.ts'

const REVIEW_STEP = `      - uses: anthropics/claude-code-action@v1
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          prompt: |
            PR NUMBER: \${{ github.event.pull_request.number }}
            Review this pull request for bugs. The branch is already checked out. Use \`gh pr comment\` to post what you find.
`

const PLUGIN_STEP = `      - uses: anthropics/claude-code-action@v1
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          plugin_marketplaces: "https://github.com/anthropics/claude-plugins-official.git"
          plugins: "code-review@claude-plugins-official"
          prompt: "/code-review:code-review --comment \${{ github.repository }}/pull/\${{ github.event.pull_request.number }}"
          claude_args: '--allowedTools "mcp__github_inline_comment__create_inline_comment"'
`

interface File {
  on?: string
  root?: string
  condition?: string
  permissions?: string
  job?: string
  steps?: string
}

function file({ on = 'pull_request:', root = '', condition, permissions = '{ contents: read, pull-requests: read, id-token: write }', job = '', steps = REVIEW_STEP }: File = {}): string {
  return `on:
  ${on}
${root}jobs:
  review:
${condition ? `    if: ${condition}\n` : ''}    runs-on: ubuntu-latest
    permissions: ${permissions}
${job}    steps:
      - uses: actions/checkout@v6
${steps}`
}

function check(input: File | string) {
  const report = checkWorkflow(typeof input === 'string' ? input : file(input))
  if (report.status !== 'checked')
    throw new Error(`Expected a report, got ${report.status}`)
  return report
}

function outcomes(input: File | string) {
  return Object.fromEntries((check(input).moments ?? []).map(({ id, outcome }) => [id, outcome]))
}

function setup(input: File | string, id: string) {
  return check(input).setup.find(answer => answer.id === id)
}

describe('files that are not a Claude workflow', () => {
  it.each([
    ['', 'empty'],
    ['# on: pull_request\n# jobs: {}\n', 'commented-out'],
    ['name: Notes\n', 'not-a-workflow'],
    ['on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm install -g @anthropic-ai/claude-code\n', 'no-claude'],
  ])('reads %j as %s', (text, status) => {
    expect(checkWorkflow(text)).toMatchObject({ status })
  })

  it('names the line of a YAML mistake', () => {
    expect(checkWorkflow('on: push\njobs:\n  a: "b\n')).toMatchObject({ status: 'invalid', line: expect.any(Number) })
  })

  it('explains a YAML alias that is not defined', () => {
    expect(checkWorkflow('on: push\njobs:\n  review: *review\n')).toMatchObject({ status: 'invalid', message: expect.stringContaining('review') })
  })

  it.each([
    ['in the prompt', { steps: REVIEW_STEP.replace('github.event.pull_request.number', 'github.event.@number') }, '`github.event.@number`', 13],
    ['in a condition', { condition: '"github.event.pull_request.draft =="' }, '`github.event.pull_request.draft ==`', 5],
  ])('names an expression with a mistake %s', (_, input, message, line) => {
    expect(checkWorkflow(file(input))).toMatchObject({ status: 'invalid', message: expect.stringContaining(message), line })
  })

  it('points to the file that a job or a local action calls', () => {
    expect(checkWorkflow('on: pull_request\njobs:\n  review:\n    uses: acme/ci/.github/workflows/claude.yml@v1\n')).toEqual({ status: 'elsewhere', file: 'acme/ci/.github/workflows/claude.yml@v1' })
    expect(checkWorkflow('on: pull_request\njobs:\n  review:\n    steps:\n      - uses: ./.github/actions/claude-review\n')).toEqual({ status: 'elsewhere', file: './.github/actions/claude-review' })
  })

  it('reads a file inside a Markdown code fence', () => {
    expect(outcomes(`\`\`\`yaml\n${file()}\`\`\``)).toMatchObject({ opened: 'runs' })
  })
})

describe('what happens to a pull request', () => {
  it('uses GitHub’s default types when the file names none', () => {
    expect(outcomes({})).toEqual({ opened: 'runs', pushed: 'runs', draft: 'runs', ready: 'no', fork: 'stops', bot: 'fails', comment: 'no' })
  })

  it('runs once when a push is not in the types', () => {
    const report = check({ on: 'pull_request: { types: [opened] }' })
    expect(outcomes({ on: 'pull_request: { types: [opened] }' })).toMatchObject({ pushed: 'no' })
    expect(report.followUp).toMatchObject({ isGap: true, text: expect.stringMatching(/^No\./) })
  })

  it('knows that Anthropic’s plugin stops after its first comment and skips drafts', () => {
    expect(outcomes({ on: 'pull_request: { types: [opened, synchronize, ready_for_review] }', steps: PLUGIN_STEP })).toMatchObject({ opened: 'runs', pushed: 'stops', draft: 'stops', ready: 'runs' })
  })

  it('says that a skipped draft never gets its review', () => {
    const report = check({ condition: 'github.event.pull_request.draft == false' })
    expect(report.moments?.find(({ id }) => id === 'ready')).toMatchObject({ outcome: 'no', isGap: true })
  })

  it('waits for a mention when there is no prompt', () => {
    const steps = '      - uses: anthropics/claude-code-action@v1\n        with:\n          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}\n'
    expect(outcomes({ steps })).toMatchObject({ opened: 'waits', pushed: 'waits' })
  })

  it('runs the security review once, unless the file asks for every commit', () => {
    const steps = '      - uses: anthropics/claude-code-security-review@main\n        with:\n          claude-api-key: ${{ secrets.ANTHROPIC_API_KEY }}\n'
    expect(outcomes({ steps })).toMatchObject({ opened: 'runs', pushed: 'stops' })
    expect(outcomes({ steps: `${steps}          run-every-commit: true\n` })).toMatchObject({ pushed: 'runs' })
  })
})

describe('conditions', () => {
  it.each([
    ['github.event.pull_request.head.repo.full_name == github.repository', { opened: 'runs', fork: 'no' }],
    ['${{ !github.event.pull_request.head.repo.fork }}', { opened: 'runs', fork: 'no' }],
    ['github.actor != \'dependabot[bot]\'', { opened: 'runs', bot: 'no' }],
    ['github.event.pull_request.user.type != \'Bot\'', { opened: 'runs', bot: 'no' }],
    ['github.repository == \'acme/app\'', { opened: 'runs' }],
    ['contains(fromJSON(\'["OWNER","MEMBER","COLLABORATOR"]\'), github.event.pull_request.author_association)', { opened: 'runs', fork: 'no' }],
    ['github.event.pull_request.author_association == \'OWNER\'', { opened: 'maybe' }],
    ['contains(github.event.pull_request.labels.*.name, \'review\')', { opened: 'maybe' }],
    ['vars.CLAUDE == \'on\' && github.event.pull_request.draft == false', { opened: 'maybe', draft: 'no' }],
    ['github.event.pull_request.user.login == \'octocat\'', { opened: 'maybe', bot: 'no' }],
  ])('reads %s', (condition, expected) => {
    expect(outcomes({ condition: JSON.stringify(condition) })).toMatchObject(expected)
  })

  it('skips a job whose needed job was skipped, unless it always runs', () => {
    const text = (condition: string) => `on: pull_request
jobs:
  gate:
    if: false
    runs-on: ubuntu-latest
    steps: [{ run: exit 0 }]
  review:
    needs: gate
    if: ${condition}
    runs-on: ubuntu-latest
    permissions: { id-token: write }
    steps:
${REVIEW_STEP}`
    expect(check(text('github.event.pull_request.draft == false')).moments).toBeUndefined()
    expect(outcomes(text('always()'))).toMatchObject({ opened: 'runs' })
  })

  it('reads a flag in env that tells whether a secret exists', () => {
    const steps = REVIEW_STEP.replace('- uses', '- if: env.HAS_KEY == \'true\'\n        uses')
    expect(outcomes({ job: '    env:\n      HAS_KEY: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN != \'\' }}\n', steps })).toMatchObject({ opened: 'runs' })
  })
})

describe('comments', () => {
  const on = 'issue_comment: { types: [created] }'

  it('tries the words that the file waits for', () => {
    const report = check({ on, condition: '"github.event.issue.pull_request && startsWith(github.event.comment.body, \'/ai-review\')"' })
    expect(report.moments?.find(({ id }) => id === 'comment')).toMatchObject({ outcome: 'runs', text: expect.stringContaining('/ai-review') })
  })

  it('stops the plugin when someone asks for a second review', () => {
    expect(outcomes({ on, steps: PLUGIN_STEP })).toMatchObject({ comment: 'stops' })
  })

  it('warns when any comment stops a review that is still going', () => {
    const root = 'concurrency:\n  group: review-${{ github.event.issue.number || github.event.pull_request.number }}\n  cancel-in-progress: true\n'
    expect(setup({ on: `${on}\n  pull_request:`, root }, 'concurrency')).toMatchObject({ level: 'change', text: expect.stringContaining('comment') })
  })
})

describe('forks', () => {
  it('fails for an outsider on pull_request_target', () => {
    expect(outcomes({ on: 'pull_request_target:' })).toMatchObject({ fork: 'fails' })
  })

  it('says when a stranger can start a run with secrets', () => {
    const steps = `${REVIEW_STEP}          github_token: \${{ secrets.GITHUB_TOKEN }}\n          allowed_non_write_users: "*"\n`
    expect(outcomes({ on: 'pull_request_target:', steps })).toMatchObject({ fork: 'stops' })
    const open = { on: 'pull_request_target:', permissions: 'write-all', steps: `${steps}          allow_fork_prs: true\n` }
    expect(outcomes(open)).toMatchObject({ fork: 'runs' })
    expect(setup(open, 'anyone')).toMatchObject({ level: 'broken' })
  })

  it('warns about a stranger’s code in the main folder, but not in its own folder', () => {
    const checkout = (path: string) => `      - uses: actions/checkout@v6\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n${path}`
    expect(setup({ on: 'pull_request_target:', steps: checkout('') + REVIEW_STEP }, 'checkout')).toMatchObject({ level: 'broken' })
    expect(setup({ on: 'pull_request_target:', steps: checkout('          path: pr-head\n') + REVIEW_STEP }, 'checkout')).toBeUndefined()
    expect(setup({ steps: checkout('') + REVIEW_STEP }, 'checkout')).toBeUndefined()
  })
})

describe('does it check a fix', () => {
  const follow = (extra: string) => check({ steps: `${REVIEW_STEP}            ${extra}\n` }).followUp

  it.each([
    ['Read your previous comments first and say which are fixed.', false],
    ['Skip anything you already commented on.', false],
    ['Do not flag pre-existing issues.', true],
    ['Be kind.', true],
  ])('reads “%s”', (line, isGap) => {
    expect(follow(line)).toMatchObject({ isGap })
  })
})

describe('login and permissions', () => {
  const step = (inputs: string) => `      - uses: anthropics/claude-code-action@v1\n        with:\n          prompt: Review this pull request\n${inputs}`
  const KEY = '          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}\n'
  const TOKEN = '          claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n'

  it.each([
    [TOKEN, 'good', 'Claude plan'],
    [KEY, 'good', 'You pay for each run'],
    [KEY + TOKEN, 'change', 'the API key wins'],
    ['', 'broken', 'no login'],
    ['          use_bedrock: true\n', 'good', 'cloud provider'],
    ['          anthropic_api_key: sk-ant-api03-notarealkey\n', 'broken', 'written in this file'],
  ])('reads %j', (inputs, level, text) => {
    expect(setup({ steps: step(inputs) }, 'login')).toMatchObject({ level, text: expect.stringContaining(text) })
  })

  it('needs id-token for Claude’s own GitHub login, and not with another token', () => {
    const permissions = '{ contents: read, pull-requests: write }'
    expect(setup({ permissions, steps: step(KEY) }, 'permissions')).toMatchObject({ level: 'broken', text: expect.stringContaining('id-token') })
    expect(setup({ permissions, steps: step(`${KEY}          github_token: \${{ secrets.GITHUB_TOKEN }}\n`) }, 'permissions')).toMatchObject({ level: 'good' })
  })

  it('says when the job token cannot post', () => {
    const steps = `${REVIEW_STEP}          github_token: \${{ github.token }}\n`
    expect(setup({ permissions: '{ contents: read }', steps }, 'permissions')).toMatchObject({ level: 'broken', text: expect.stringContaining('pull-requests: write') })
    expect(setup({ permissions: '{ contents: read }', steps: `${steps}          claude_args: --json-schema '{}'\n` }, 'permissions')).toMatchObject({ level: 'good' })
  })

  it('questions write access to code for a review', () => {
    expect(setup({ permissions: '{ contents: write, id-token: write }' }, 'permissions')).toMatchObject({ level: 'change', text: expect.stringContaining('push code') })
  })
})

describe('where the review shows up', () => {
  it('says when the plugin posts nothing', () => {
    expect(setup({ steps: PLUGIN_STEP.replace(' --comment', '') }, 'place')).toMatchObject({ level: 'broken', text: expect.stringContaining('--comment') })
  })

  it('says when the plugin cannot comment on lines', () => {
    expect(setup({ steps: PLUGIN_STEP.replace(/ {10}claude_args.*\n/, '') }, 'place')).toMatchObject({ level: 'broken' })
  })

  it('says when one updated comment does not work', () => {
    const steps = `${REVIEW_STEP}          use_sticky_comment: true\n`
    expect(setup({ steps }, 'place')).toMatchObject({ level: 'change' })
    expect(setup({ steps: `${steps}          track_progress: true\n` }, 'place')).toMatchObject({ level: 'good' })
  })
})

describe('settings from the beta', () => {
  it('says that version 1 ignores the old prompt', () => {
    const steps = REVIEW_STEP.replace('prompt: |', 'direct_prompt: |')
    expect(setup({ steps }, 'version')).toMatchObject({ level: 'broken', text: expect.stringContaining('`direct_prompt` is now prompt') })
    expect(outcomes({ steps })).toMatchObject({ opened: 'waits' })
    expect(outcomes({ steps: steps.replace('@v1', '@beta') })).toMatchObject({ opened: 'runs' })
  })
})

describe('the corrected file', () => {
  function corrected(input: File | string) {
    const { correction } = check(input)
    if (!correction)
      throw new Error('Expected a corrected file')
    return { ...correction, data: parse(correction.text) }
  }

  it('keeps every comment and every other line', () => {
    const text = `# Reviews by Claude\n${file({ job: '    # Do not remove\n' })}`
    const lines = corrected(text).text.split('\n')
    expect(text.split('\n').filter(line => !lines.includes(line))).toEqual([])
  })

  it('adds a time limit and stops old runs', () => {
    expect(corrected({}).data.jobs.review).toMatchObject({
      'timeout-minutes': 30,
      'concurrency': { 'group': '${{ github.workflow }}-review-${{ github.event.pull_request.number }}', 'cancel-in-progress': true },
    })
  })

  it('gives runs without a pull request their own group', () => {
    expect(corrected({ on: 'pull_request:\n  workflow_dispatch:' }).data.jobs.review.concurrency.group).toContain('|| github.run_id')
  })

  it('makes the plugin post its review', () => {
    const steps = PLUGIN_STEP.replace(' --comment', '').replace(/ {10}claude_args.*\n/, '')
    const [, claude] = corrected({ steps }).data.jobs.review.steps
    expect(claude.with.prompt).toMatch(/^\/code-review:code-review --comment \$/)
    expect(claude.with.claude_args).toBe('--allowedTools "mcp__github_inline_comment__create_inline_comment"')
  })

  it.each([
    ['\'--allowedTools "Read,Grep"\'', '--allowedTools "mcp__github_inline_comment__create_inline_comment,Read,Grep"'],
    ['--max-turns 5', '--allowedTools mcp__github_inline_comment__create_inline_comment --max-turns 5'],
    ['|\n            --max-turns 5\n', '--allowedTools mcp__github_inline_comment__create_inline_comment\n--max-turns 5\n'],
  ])('adds the comment tool to claude_args %j', (args, expected) => {
    const steps = PLUGIN_STEP.replace(/claude_args.*/, `claude_args: ${args}`)
    expect(corrected({ steps }).data.jobs.review.steps[1].with.claude_args).toBe(expected)
  })

  it.each([
    ['pull_request: { types: [opened, synchronize] }', ['opened', 'synchronize', 'ready_for_review']],
    ['pull_request:\n    types:\n      - opened\n', ['opened', 'ready_for_review']],
    ['pull_request:', ['opened', 'synchronize', 'reopened', 'ready_for_review']],
    ['pull_request:\n    branches: [main]', ['opened', 'synchronize', 'reopened', 'ready_for_review']],
  ])('starts when a draft is ready: %j', (on, types) => {
    expect(corrected({ on, condition: '"!github.event.pull_request.draft"' }).data.on.pull_request.types).toEqual(types)
  })

  it('starts when a draft is ready, from the short form of on', () => {
    const text = file({ condition: '"!github.event.pull_request.draft"' }).replace('on:\n  pull_request:\n', 'on: [pull_request, workflow_dispatch]\n')
    expect(corrected(text).data.on).toEqual({ pull_request: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] }, workflow_dispatch: null })
  })

  it.each(['{ contents: read }', '\n      contents: read', 'read-all', '{}'])('lets Claude log in to GitHub from permissions: %j', (permissions) => {
    expect(corrected({ permissions }).data.jobs.review.permissions).toMatchObject({ 'contents': 'read', 'id-token': 'write' })
  })

  it('adds permissions when the file has none', () => {
    const text = file().replace(/ {4}permissions.*\n/, '')
    expect(corrected(text).data.jobs.review.permissions).toMatchObject({ 'contents': 'read', 'id-token': 'write' })
  })

  it('takes a written key out of the file', () => {
    const steps = REVIEW_STEP.replace(/claude_code_oauth_token.*/, 'anthropic_api_key: "sk-ant-api03-notarealkey"')
    expect(corrected({ steps }).text).not.toContain('sk-ant-')
  })

  it('has nothing left to correct after one pass', () => {
    const steps = PLUGIN_STEP.replace(' --comment', '')
    expect(check(corrected({ on: 'pull_request: { types: [opened] }', condition: '"!github.event.pull_request.draft"', permissions: '{}', steps }).text).correction).toBeUndefined()
  })
})
