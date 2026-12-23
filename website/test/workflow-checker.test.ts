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
    expect(checkWorkflow('on: pull_request\njobs:\n  review:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/claude-review\n')).toEqual({ status: 'elsewhere', file: './.github/actions/claude-review' })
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
    ['github.actor != \'dependabot[bot]\'', { opened: 'runs', bot: 'fails' }],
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

/** What the page says about one moment. */
function textAt(input: File | string, id: string) {
  return check(input).moments?.find(moment => moment.id === id)?.text
}

const PUSH_STEP = '      - run: npx @anthropic-ai/claude-code -p "Review this change for bugs"\n        env:\n          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n'

describe('filters', () => {
  it('never runs when the filters leave out every branch', () => {
    const report = check({ on: 'pull_request: { branches-ignore: ["**"] }' })
    expect(report).toMatchObject({ moments: undefined, summary: expect.stringMatching(/^Claude never runs\. The filters/) })
    expect(check({ on: 'pull_request: { branches: ["!release/**"] }' }).summary).toMatch(/^Claude never runs\./)
  })

  it.each([
    ['branches-ignore: [main]', 'maybe', 'Not for pull requests into `main`.'],
    ['branches: ["**", "!release/**"]', 'runs', 'Not for pull requests into `release/**`.'],
    ['branches: [main]', 'runs', 'Only for pull requests into `main`.'],
    ['branches: ["release/**"]', 'maybe', 'Only for pull requests into `release/**`.'],
    ['paths: ["src/**"]', 'runs', 'Only when certain files change.'],
  ])('names the limit of %s', (filter, outcome, text) => {
    expect(outcomes({ on: `pull_request: { ${filter} }` })).toMatchObject({ opened: outcome })
    expect(textAt({ on: `pull_request: { ${filter} }` }, 'opened')).toContain(text)
  })

  it('knows that a push starts Claude Code for some branches', () => {
    const on = 'push: { branches: ["feature/**"] }\n  pull_request: { types: [opened] }'
    expect(outcomes({ on, steps: PUSH_STEP })).toMatchObject({ opened: 'runs', pushed: 'maybe' })
    expect(textAt({ on, steps: PUSH_STEP }, 'pushed')).toContain('`feature/**`')
    expect(outcomes({ on: 'push: { tags: ["v*"] }\n  pull_request: { types: [opened] }', steps: PUSH_STEP })).toMatchObject({ pushed: 'no' })
  })

  it('knows that Claude’s action ends with an error on push', () => {
    expect(outcomes({ on: 'push:' })).toMatchObject({ pushed: 'fails' })
    expect(check({ on: 'push:' }).summary).toMatch(/^Every run fails\./)
    expect(setup({ on: 'push:' }, 'event')).toMatchObject({ level: 'broken', text: expect.stringContaining('`push`') })
  })
})

describe('who and where', () => {
  it('cannot know whether the person is the owner', () => {
    expect(outcomes({ condition: 'github.actor == github.repository_owner' })).toMatchObject({ opened: 'maybe', bot: 'no' })
    expect(textAt({ condition: 'github.actor == github.repository_owner' }, 'opened')).toBe('Perhaps. It depends on who does it.')
  })

  it.each([
    ['github.repository != \'acme/template\'', 'Yes. Claude runs. Not in the repository `acme/template`.'],
    ['github.repository_owner != \'acme\'', 'Yes. Claude runs. Not in repositories of `acme`.'],
    ['github.repository == \'acme/app\'', 'Yes. Claude runs. Only in the repository `acme/app`.'],
    ['github.repository_owner == \'acme\'', 'Yes. Claude runs. Only in repositories of `acme`.'],
  ])('names the repository in %s', (condition, text) => {
    expect(textAt({ condition }, 'opened')).toBe(text)
  })

  it('does not say yes when a repository name is behind a `!`', () => {
    expect(outcomes({ condition: '"!(github.repository_owner == \'acme\')"' })).toMatchObject({ opened: 'maybe' })
  })

  it('does not call every bot skipped when only one is', () => {
    expect(textAt({ condition: 'github.actor != \'dependabot[bot]\'' }, 'bot')).toMatch(/^Dependabot is skipped\. For Renovate and other bots, the run fails\./)
    expect(textAt({ condition: 'github.event.pull_request.user.type != \'Bot\'' }, 'bot')).toBe('No. Bots are skipped.')
  })
})

describe('drafts', () => {
  it.each([
    ['opened, ready_for_review', 'Yes. A draft gets a run when it opens.', 'also when it has already looked at the draft'],
    ['ready_for_review, synchronize', 'Yes, on a push to the draft. Opening it starts nothing.', 'also when it has already looked at the draft'],
    ['opened, synchronize, ready_for_review', 'Yes. Drafts get a run too, also on every push.', 'also when it has already looked at the draft'],
  ])('counts every run of a draft with types %s', (types, draft, ready) => {
    const on = `pull_request: { types: [${types}] }`
    expect(textAt({ on }, 'draft')).toBe(draft)
    expect(textAt({ on }, 'ready')).toContain(ready)
  })

  it('has no draft row to answer when the file waits for ready_for_review only', () => {
    expect(textAt({ on: 'pull_request: { types: [ready_for_review] }' }, 'draft')).toBe('No. Claude waits until the draft is ready.')
  })
})

describe('steps that can never run', () => {
  it.each([
    ['a draft that is compared with a word', { condition: 'github.event.pull_request.draft == \'false\'' }],
    ['a job that is switched off', { condition: 'false' }],
    ['a step that is switched off', { steps: REVIEW_STEP.replace('- uses', '- if: false\n        uses') }],
  ])('says so for %s', (_, input) => {
    expect(check(input)).toMatchObject({ moments: undefined, summary: 'Claude never runs. An `if` line in this file is always false.' })
  })

  it('does not trust an `if` that YAML or GitHub reads in another way', () => {
    expect(textAt({ condition: '!github.event.pull_request.draft' }, 'opened')).toMatch(/^Perhaps\. An `if` line starts with `!` without quotes\./)
    expect(textAt({ condition: '${{ github.event.pull_request.draft }} && true' }, 'opened')).toMatch(/^Perhaps\. An `if` line has text/)
  })
})

describe('files that GitHub refuses', () => {
  it.each([
    ['secrets in the condition of a job', { condition: 'secrets.TOKEN != \'\'' }, '`secrets`', 5],
    ['env in the condition of a job', { root: 'env: { ON: "true" }\n', condition: 'env.ON == \'true\'' }, '`env`', 6],
    ['a function that does not exist', { condition: 'startWith(github.head_ref, \'fix\')' }, '`startWith()`', 5],
    ['double quotes in an expression', { condition: 'github.event.action == "opened"' }, 'github.event.action', 5],
    ['a job that needs a missing job', { job: '    needs: [build]\n' }, '`build`', 7],
    ['an event that does not exist', { on: 'pull_requests:' }, '`pull_requests`', 2],
    ['a type that does not exist', { on: 'pull_request: { types: [open] }' }, '`open`', 2],
    ['a filter for comments', { on: 'issue_comment: { paths: [src] }' }, '`paths`', 2],
    ['an unknown key at the top', { root: 'settings: 1\n' }, '`settings`', 3],
  ])('names %s', (_, input, message, line) => {
    expect(checkWorkflow(file(input))).toMatchObject({ status: 'invalid', message: expect.stringContaining(message), line })
  })

  it('names an expression without an end', () => {
    expect(checkWorkflow(file({ job: '    name: ${{ github.actor\n' }))).toMatchObject({ status: 'invalid' })
  })

  it('names two jobs that wait for each other', () => {
    expect(checkWorkflow(`${file({ job: '    needs: build\n' })}  build:\n    needs: review\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n`)).toMatchObject({ status: 'invalid' })
  })

  it('accepts braces inside the quotes of an expression', () => {
    expect(outcomes({ condition: '${{ fromJSON(\'{"a":{"b":true}}\').a.b }}' })).toMatchObject({ opened: 'runs' })
    const matrix = '  other:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix: ${{ fromJSON(\'{"include":[{"a":{"b":1}}]}\') }}\n    steps: [{ run: "true" }]\n'
    expect(outcomes(`${file()}${matrix}`)).toMatchObject({ opened: 'runs' })
  })

  it('accepts secrets and env in the condition of a step', () => {
    expect(outcomes({ root: 'env: { ON: "true" }\n', steps: REVIEW_STEP.replace('- uses', '- if: env.ON == \'true\'\n        uses') })).toMatchObject({ opened: 'runs' })
  })
})

describe('what holds a run back', () => {
  it('cannot know what another step writes into the prompt', () => {
    const steps = REVIEW_STEP.replace(/prompt: \|[\s\S]*/, 'prompt: ${{ steps.prompt.outputs.text }}\n')
    expect(outcomes({ steps })).toMatchObject({ opened: 'maybe', pushed: 'maybe' })
    expect(textAt({ steps }, 'opened')).toContain('The prompt comes from another step')
  })

  it('says that an environment can wait for a person', () => {
    const { moments } = check({ job: '    environment: production\n' })
    expect(moments?.find(({ id }) => id === 'opened')).toMatchObject({ outcome: 'maybe', source: 'environments', text: 'Perhaps. The job uses the environment `production`, which can ask a person to approve first.' })
  })

  it('puts a login that cannot work in the headline', () => {
    const permissions = '{ contents: read, pull-requests: write }'
    expect(check({ permissions }).summary).toBe('Every run fails. Claude cannot log in to GitHub.')
    expect(outcomes({ permissions })).toMatchObject({ opened: 'fails', pushed: 'fails', draft: 'fails' })
  })
})

describe('runs that overlap', () => {
  const group = (name: string, on?: string) => setup({ ...on && { on }, job: `    concurrency: { group: ${JSON.stringify(name)}, cancel-in-progress: true }\n` }, 'concurrency')

  it.each([
    ['one fixed name', 'claude', undefined],
    ['the name of the workflow', '${{ github.workflow }}', undefined],
    ['github.ref on pull_request_target', 'review-${{ github.ref }}', 'pull_request_target:'],
  ])('warns that all pull requests share %s', (_, name, on) => {
    expect(group(name, on)).toMatchObject({ level: 'change', text: expect.stringMatching(/^All pull requests share one group, so a run for one stops the review of another\./) })
  })

  it('says that nothing stops when each run has a name of its own', () => {
    expect(group('${{ github.run_id }}')).toMatchObject({ level: 'change', text: expect.stringMatching(/^Every run gets a group of its own/) })
    expect(group('${{ github.sha }}')).toMatchObject({ level: 'change', text: expect.stringMatching(/^Every run gets a group of its own/) })
  })

  it.each(['${{ github.head_ref }}', 'r-${{ github.ref }}', '${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}'])('accepts %s', (name) => {
    expect(group(name)).toMatchObject({ level: 'good' })
  })

  it('knows which runs a new comment stops', () => {
    const on = 'pull_request:\n  issue_comment: { types: [created] }'
    const root = (group: string) => `concurrency: { group: ${JSON.stringify(group)}, cancel-in-progress: true }\n`
    const number = '${{ github.event.pull_request.number || github.event.issue.number }}'
    expect(setup({ on, root: root(number) }, 'concurrency')?.text).toMatch(/^Any new comment on the pull request stops a review/)
    expect(setup({ on, root: root(`${number}-\${{ github.event_name }}`) }, 'concurrency')?.text).toMatch(/^When Claude works on a comment/)
  })

  it('says that a run waits when nothing cancels it', () => {
    expect(setup({ job: '    concurrency: "${{ github.ref }}"\n' }, 'concurrency')).toMatchObject({ level: 'change', text: expect.stringMatching(/^The second run waits/) })
  })
})

describe('comments', () => {
  const on = 'issue_comment: { types: [created] }'

  it.each([
    ['the whole comment', 'github.event.comment.body == \'/review\'', 'Yes, with the comment “/review”.'],
    ['two words together', 'contains(github.event.comment.body, \'@bot\') && contains(github.event.comment.body, \'please\')', 'Yes, with the comment “@bot please”.'],
    ['either word', 'contains(github.event.comment.body, \'/ask\') || contains(github.event.comment.body, \'/review\')', 'Yes, with the comment “'],
  ])('finds a comment that starts Claude for %s', (_, condition, text) => {
    expect(textAt({ on, condition }, 'comment')).toContain(text)
  })

  it('counts a comment on a line of the change', () => {
    expect(textAt({ on: 'pull_request_review_comment: { types: [created] }' }, 'comment')).toMatch(/^Yes, with a comment on a line/)
    expect(textAt({ on: 'pull_request_review: { types: [submitted] }' }, 'comment')).toMatch(/^Yes, with a review/)
  })

  it('has no answer about drafts and bots when only comments start the file', () => {
    expect(check({ on }).moments?.map(({ id }) => id)).toEqual(['opened', 'pushed', 'fork', 'comment'])
    expect(check({ on }).summary).toBe('Claude waits until someone asks in a comment.')
  })

  it('says perhaps when the words come from a setting', () => {
    expect(outcomes({ on, condition: 'contains(github.event.comment.body, vars.TRIGGER)' })).toMatchObject({ comment: 'maybe' })
  })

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
  it('says perhaps when another step decides about forks or bots', () => {
    const withInputs = (inputs: string) => REVIEW_STEP.replace('          prompt:', `${inputs}          prompt:`)
    const forks = withInputs('          github_token: ${{ github.token }}\n          allowed_non_write_users: "*"\n          allow_fork_prs: ${{ needs.gate.outputs.trusted }}\n')
    expect(outcomes({ on: 'pull_request_target:', steps: forks })).toMatchObject({ fork: 'maybe' })
    expect(outcomes({ steps: withInputs('          allowed_bots: ${{ vars.BOTS }}\n') })).toMatchObject({ bot: 'maybe' })
  })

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

describe('files that no pull request starts', () => {
  it('names only the events that reach Claude', () => {
    const on = 'issues: { types: [labeled] }\n  issue_comment: { types: [created] }\n  workflow_dispatch:'
    const { summary } = check({ on, condition: 'github.event_name == \'issues\' || github.event_name == \'workflow_dispatch\'' })
    expect(summary).toBe('A pull request does not start this file by itself. It can run when something happens to an issue, or when someone starts it by hand.')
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
