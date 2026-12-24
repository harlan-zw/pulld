/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions look like template strings. */

/** Workflow files with the answer that each one must get. Most of them come from two adversarial reviews. */

interface Parts {
  on?: string
  /** Lines at the top of the file. */
  root?: string
  /** Lines of the job that runs Claude. */
  job?: string
  permissions?: string
  uses?: string
  /** Lines of the step that runs Claude, beside `uses` and `with`. */
  step?: string
  login?: string
  inputs?: string
  /** More jobs, at the end. */
  jobs?: string
}

const LOGIN = 'claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}'
const PROMPT = 'prompt: Review this pull request and post what you find with gh pr comment.'

function indent(text: string, spaces: number): string {
  return text ? `${text.split('\n').map(line => line && ' '.repeat(spaces) + line).join('\n')}\n` : ''
}

export function file({ on = 'pull_request:', root = '', job = '', permissions = 'permissions: { contents: read, id-token: write }', uses = 'anthropics/claude-code-action@v1', step = '', login = LOGIN, inputs = PROMPT, jobs = '' }: Parts = {}): string {
  return `name: Claude\non:\n${indent(on, 2)}${root && `${root}\n`}jobs:\n  review:\n    runs-on: ubuntu-latest\n${indent(permissions, 4)}${indent(job, 4)}    steps:\n      - uses: actions/checkout@v6\n      - uses: ${uses}\n${indent(step, 8)}        with:\n${indent(login, 10)}${indent(inputs, 10)}${indent(jobs, 2)}`
}

const TOOL = 'claude_args: \'--allowedTools "mcp__github_inline_comment__create_inline_comment"\''
export function plugin({ comment = ' --comment', tool = TOOL, name = 'code-review@claude-plugins-official', source = 'https://github.com/anthropics/claude-plugins-official.git', after = '', more = '' } = {}): string {
  return [`plugin_marketplaces: "${source}"`, `plugins: "${name}"`, `prompt: "/code-review:code-review${comment} \${{ github.repository }}/pull/\${{ github.event.pull_request.number }}${after}"`, tool, more].filter(Boolean).join('\n')
}

/** Another job, with one step that does nothing. */
export function other(id: string, lines = ''): string {
  return `${id}:\n  runs-on: ubuntu-latest\n${indent(lines, 2)}  steps: [{ run: "true" }]`
}

export const types = (names: string) => `pull_request: { types: [${names}] }`
const OPEN_AND_PUSH = types('opened, synchronize')

/** The answers to: opens, push, draft, shows up. Or one word when there is no answer. */
export type Expected = 'empty' | 'refused' | 'idle' | 'no-claude' | `${Word} ${Word} ${Word} ${Word}`
type Word = 'yes' | 'no' | 'perhaps'

const ALL = 'yes yes yes perhaps'
const OPEN = 'perhaps perhaps perhaps perhaps'
const NEVER = 'no no no no'

export const CASES: Record<string, [name: string, text: string, expected: Expected][]> = {
  'plain files': [
    ['a prompt and the default types', file(), ALL],
    ['`on` as a word', file().replace('on:\n  pull_request:', 'on: pull_request'), ALL],
    ['`on` as a list', file().replace('on:\n  pull_request:', 'on: [pull_request, issue_comment]'), ALL],
    ['`on` in quotes', file().replace('\non:', '\n"on":'), ALL],
    ['pull_request_target', file({ on: 'pull_request_target:' }), ALL],
    ['Windows line ends', file().replaceAll('\n', '\r\n'), ALL],
    ['a byte order mark', `\uFEFF${file()}`, ALL],
    ['three dashes first', `---\n${file()}`, ALL],
    ['a tab before a comment', file().replace('ubuntu-latest', 'ubuntu-latest\t# hi'), ALL],
    ['a tab as indentation', file().replace('    runs-on', '\truns-on'), 'refused'],
    ['a code fence around the file', `\`\`\`yaml\n${file()}\`\`\``, ALL],
    ['an anchor', file({ job: 'env: &e { A: b }', jobs: other('b', 'env: *e') }), ALL],
    ['an anchor on the types', file({ on: 'pull_request: &f\n  types: [opened]' }), 'yes no yes perhaps'],
    ['an alias that does not exist', file({ job: 'env: *missing' }), 'refused'],
    ['an alias that does not exist, in a list', file({ on: 'pull_request: { branches: [*main] }' }), 'refused'],
    ['an alias that does not exist, for a trigger', file({ on: 'push: { branches: *main }\npull_request:' }), 'refused'],
    ['nothing but comments', '# on: pull_request\n# jobs: {}\n', 'empty'],
    ['a merge queue too', file({ on: 'pull_request:\nmerge_group:' }), ALL],
  ],
  'types': [
    ['opened', file({ on: types('opened') }), 'yes no yes perhaps'],
    ['opened and ready', file({ on: types('opened, ready_for_review') }), 'yes no yes perhaps'],
    ['ready and push, not opened', file({ on: types('ready_for_review, synchronize') }), 'no yes yes perhaps'],
    ['ready only', file({ on: types('ready_for_review') }), 'no no no perhaps'],
    ['opened and edited', file({ on: types('opened, edited') }), 'yes no yes perhaps'],
    ['labeled only', file({ on: types('labeled') }), 'idle'],
    ['review_requested only', file({ on: types('review_requested') }), 'idle'],
    ['closed only', file({ on: types('closed') }), 'idle'],
  ],
  'other events': [
    ['comments', file({ on: 'issue_comment: { types: [created] }' }), 'idle'],
    ['a comment that is `/review`', file({ on: 'issue_comment: { types: [created] }', job: 'if: github.event.issue.pull_request && github.event.comment.body == \'/review\'' }), 'idle'],
    ['pushes to every branch', file({ on: 'push: { branches: ["**"] }' }), 'idle'],
    ['pushes to some branches, and opened', file({ on: `push: { branches: ["feature/**"] }\n${types('opened')}` }), 'yes no yes perhaps'],
    ['another workflow that calls it', file({ on: 'workflow_call:' }), 'idle'],
    ['another workflow that ends', file({ on: 'workflow_run: { workflows: [CI], types: [completed] }' }), 'idle'],
    ['a merge queue', file({ on: 'merge_group:' }), 'idle'],
    ['by hand', file({ on: 'workflow_dispatch:' }), 'idle'],
    ['the event decides, with a comment beside it', file({ on: `issue_comment: { types: [created] }\n${types('opened')}`, job: 'if: github.event_name == \'pull_request\' || github.event.comment.body == \'/review\'' }), 'yes no yes perhaps'],
    ['two words in a comment beside it', file({ on: `issue_comment: { types: [created] }\n${types('opened')}`, job: 'if: github.event_name == \'pull_request\' || (contains(github.event.comment.body, \'@bot\') && contains(github.event.comment.body, \'please\'))' }), 'yes no yes perhaps'],
    ['a condition that only comments meet', file({ on: 'issue_comment: { types: [created] }\npull_request:', job: 'if: contains(github.event.comment.body, \'@claude\')' }), NEVER],
  ],
  'branches and paths': [
    ['branches: main', file({ on: 'pull_request: { branches: [main] }' }), ALL],
    ['branches: release/**', file({ on: 'pull_request: { branches: ["release/**"] }' }), ALL],
    ['branches: **', file({ on: 'pull_request: { branches: ["**"] }' }), ALL],
    ['branches: ** without release/**', file({ on: 'pull_request: { branches: ["**", "!release/**"] }' }), OPEN],
    ['branches: only !main', file({ on: 'pull_request: { branches: ["!main"] }' }), OPEN],
    ['branches: !main, then **', file({ on: 'pull_request: { branches: ["!main", "**"] }' }), OPEN],
    ['branches: main and !main', file({ on: 'pull_request: { branches: [main, "!main"] }' }), OPEN],
    ['branches: an empty list', file({ on: 'pull_request: { branches: [] }' }), OPEN],
    ...['main?', 'm[a-z]+n', '[mM]ain', 'ma+n', '{main,develop}', 'refs/heads/main', 'origin/main', 'main, develop', '/main', 'main/', './main'].map((name): [string, string, Expected] => [`branches: ${name}`, file({ on: `pull_request: { branches: ["${name}"] }` }), OPEN]),
    ['branches-ignore: main', file({ on: 'pull_request: { branches-ignore: [main] }' }), OPEN],
    ['branches-ignore: main and master', file({ on: 'pull_request: { branches-ignore: [main, master] }' }), OPEN],
    ['branches-ignore: *', file({ on: 'pull_request: { branches-ignore: ["*"] }' }), OPEN],
    ['branches-ignore: many patterns', file({ on: 'pull_request: { branches-ignore: ["ma*", dev, develop, trunk, next, "fix-*", "v*", "feature/**"] }' }), OPEN],
    ['branches-ignore: **', file({ on: 'pull_request: { branches-ignore: ["**"] }' }), NEVER],
    ['branches with branches-ignore', file({ on: 'pull_request: { branches: [main], branches-ignore: [dev] }' }), OPEN],
    ...['src/**', 'src/**/*.{ts,tsx}', './src/**', '/src/**', 'src/', 'src', '!docs/**'].map((path): [string, string, Expected] => [`paths: ${path}`, file({ on: `pull_request: { paths: ["${path}"] }` }), OPEN]),
    ['paths: **', file({ on: 'pull_request: { paths: ["**"] }' }), ALL],
    ['paths: ** without !**.md', file({ on: 'pull_request: { paths: ["**", "!**.md"] }' }), OPEN],
    ['paths: **.ts and !**', file({ on: 'pull_request: { paths: ["**.ts", "!**"] }' }), OPEN],
    ['paths-ignore: four endings', file({ on: 'pull_request: { paths-ignore: ["**.md", "**.txt", "**.yml", "**.ts"] }' }), OPEN],
    ['paths-ignore: folders', file({ on: 'pull_request: { paths-ignore: ["**.md", "src/**", "a/**", ".github/**"] }' }), OPEN],
    ['paths-ignore: **', file({ on: 'pull_request: { paths-ignore: ["**"] }' }), NEVER],
    ['paths with paths-ignore', file({ on: 'pull_request: { paths: ["src/**"], paths-ignore: ["**.md"] }' }), OPEN],
  ],
  'conditions': [
    ['false', file({ job: 'if: false' }), NEVER],
    ['false on the step', file({ step: 'if: false' }), NEVER],
    ['draft compared with a word', file({ job: 'if: github.event.pull_request.draft == \'false\'' }), NEVER],
    ['not a draft', file({ job: 'if: github.event.pull_request.draft == false' }), 'yes yes no perhaps'],
    ['not a draft, with !', file({ job: 'if: ${{ !github.event.pull_request.draft }}' }), 'yes yes no perhaps'],
    ['not a draft, with ! and no quotes', file({ job: 'if: !github.event.pull_request.draft' }), OPEN],
    ['not a draft, with case()', file({ job: 'if: case(github.event.pull_request.draft, false, true)' }), 'yes yes no perhaps'],
    ['capitals', file({ job: 'if: GitHub.Event.Pull_Request.Draft == false' }), 'yes yes no perhaps'],
    ['square brackets', file({ job: 'if: github[\'event\'][\'pull_request\'].draft == false' }), 'yes yes no perhaps'],
    ['the step skips pushes', file({ on: OPEN_AND_PUSH, step: 'if: github.event.action != \'synchronize\'' }), 'yes no yes perhaps'],
    ['a pull request exists', file({ job: 'if: github.event.pull_request' }), ALL],
    ['a pull request is not null', file({ job: 'if: github.event.pull_request != null' }), ALL],
    ['it is still open', file({ job: 'if: github.event.pull_request.state == \'open\'' }), ALL],
    ['the author is a person', file({ job: 'if: github.event.pull_request.user.type != \'Bot\'' }), ALL],
    ['braces inside quotes', file({ job: 'if: ${{ fromJSON(\'{"a":{"b":true}}\').a.b }}' }), ALL],
    ['braces inside quotes, in another job', file({ jobs: 'other:\n  runs-on: ubuntu-latest\n  strategy:\n    matrix: ${{ fromJSON(\'{"include":[{"a":{"b":1}}]}\') }}\n  steps: [{ run: "true" }]' }), ALL],
    ['format with braces', file({ jobs: 'other:\n  runs-on: ubuntu-latest\n  steps:\n    - run: echo "${{ format(\'{{0}}\', 1) }}"' }), ALL],
    ['not cancelled', file({ job: 'if: ${{ !cancelled() }}' }), ALL],
    ['always', file({ job: 'if: always()' }), ALL],
    ['after a failure', file({ step: 'if: failure()' }), OPEN],
    ['a part that can fail, then something known', file({ job: 'if: contains(fromJSON(vars.NAMES), github.actor) || github.event_name == \'pull_request\'' }), OPEN],
    ['something known, then a part that can fail', file({ job: 'if: github.event_name == \'pull_request\' || contains(fromJSON(vars.NAMES), github.actor)' }), ALL],
    ['no JSON', file({ job: 'if: ${{ fromJSON(\'no\') || true }}' }), OPEN],
    ['an empty expression', file({ job: 'if: "${{ \'\' }}"' }), OPEN],
    ['an empty expression in a job before it', file({ job: 'needs: gate', jobs: other('gate', 'if: "${{ \'\' }}"') }), OPEN],
    ['an empty `if` line', file({ job: 'if:' }), ALL],
    ['text around the expression', file({ job: 'if: ${{ github.actor == \'x\' }} && true' }), OPEN],
    ['not Dependabot', file({ job: 'if: github.actor != \'dependabot[bot]\'' }), ALL],
    ['not Dependabot, by its login', file({ job: 'if: github.event.pull_request.user.login != \'renovate[bot]\'' }), ALL],
    ['no bot, by the end of the name', file({ job: 'if: ${{ !endsWith(github.actor, \'[bot]\') }}' }), ALL],
    ['no bot from a list', file({ job: 'if: ${{ !contains(fromJSON(\'["dependabot[bot]", "renovate[bot]"]\'), github.actor) }}' }), ALL],
    ['no name from a list with a person', file({ job: 'if: ${{ !contains(fromJSON(\'["dependabot[bot]", "octocat"]\'), github.actor) }}' }), OPEN],
    ['a name inside a longer text', file({ job: 'if: contains(\'octocat,hubot\', github.actor)' }), OPEN],
    ['a branch of this repository', file({ job: 'if: github.event.pull_request.head.repo.full_name == github.repository' }), ALL],
    ['a branch of this repository, by number', file({ job: 'if: github.event.pull_request.head.repo.id == github.repository_id' }), ALL],
    ['a fork only', file({ job: 'if: github.event.pull_request.head.repo.full_name != github.repository' }), NEVER],
    ...([
      ['one person', 'github.actor == \'octocat\''],
      ['the owner', 'github.actor == github.repository_owner'],
      ['everybody but the owner', 'github.actor != github.repository_owner'],
      ['the owner wrote it', 'github.event.pull_request.user.login == github.repository_owner'],
      ['the author pushes', 'github.actor == github.event.pull_request.user.login'],
      ['one repository', 'github.repository == \'acme/app\''],
      ['every repository but one', 'github.repository != \'acme/template\''],
      ['every owner but one', 'github.repository_owner != \'acme\''],
      ['a role', 'contains(fromJSON(\'["OWNER","MEMBER","COLLABORATOR"]\'), github.event.pull_request.author_association)'],
      ['a head repository that is not a fork', 'github.event.pull_request.head.repo.fork == false'],
      ['the target branch', 'github.event.pull_request.base.ref == \'main\''],
      ['the name of the branch', 'startsWith(github.head_ref, \'release/\')'],
      ['a label', 'contains(github.event.pull_request.labels.*.name, \'review\')'],
      ['the title', 'contains(github.event.pull_request.title, \'[skip]\')'],
      ['the size', 'github.event.pull_request.changed_files < 50'],
      ['a variable', 'vars.CLAUDE == \'on\''],
      ['the ref', 'github.ref == \'refs/heads/main\''],
    ] as const).map(([name, condition]): [string, string, Expected] => [name, file({ job: `if: ${JSON.stringify(condition)}` }), OPEN]),
    ['a negated repository', file({ job: 'if: ${{ !(github.repository_owner == \'acme\') }}' }), OPEN],
    ['something known saves something unknown', file({ job: 'if: github.event_name == \'pull_request\' || vars.CLAUDE == \'on\'' }), ALL],
    ['something known ends something unknown', file({ job: 'if: vars.CLAUDE == \'on\' && github.event.pull_request.draft == false' }), 'perhaps perhaps no perhaps'],
    ['an environment value on the step', file({ root: 'env: { ON: "true" }', step: 'if: env.ON == \'true\'' }), OPEN],
    ['a matrix value on the step', file({ job: 'strategy: { matrix: { a: [1, 2] } }', step: 'if: matrix.a == 3' }), OPEN],
  ],
  'jobs': [
    ['needs a plain job', file({ job: 'needs: build', jobs: other('build') }), ALL],
    ['needs a job that pull requests skip', file({ on: 'pull_request:\npush: { branches: [main] }', job: 'needs: build', jobs: other('build', 'if: github.event_name == \'push\'') }), NEVER],
    ['needs a skipped job, but always runs', file({ on: 'pull_request:\npush: { branches: [main] }', job: 'needs: build\nif: always() && github.event_name == \'pull_request\'', jobs: other('build', 'if: github.event_name == \'push\'') }), ALL],
    ['needs a job that drafts skip', file({ job: 'needs: build', jobs: other('build', 'if: github.event.pull_request.draft == false') }), 'yes yes no perhaps'],
    ['a skipped job two steps back, and one that always runs', file({ job: 'needs: mid', jobs: `${other('gate', 'if: false')}\n${other('mid', 'needs: gate\nif: always()')}` }), OPEN],
    ['a skipped job three steps back', file({ job: 'needs: late', jobs: `${other('gate', 'if: false')}\n${other('mid', 'needs: gate\nif: always()')}\n${other('late', 'needs: mid\nif: always()')}` }), OPEN],
    ['a job two steps back that may be skipped, and one that always runs', file({ job: 'needs: mid', jobs: `${other('gate', 'if: vars.ON')}\n${other('mid', 'needs: gate\nif: always()')}` }), OPEN],
    ['needs the answer of a job', file({ job: 'needs: gate\nif: needs.gate.outputs.go == \'true\'', jobs: other('gate', 'outputs: { go: "${{ steps.a.outputs.go }}" }') }), OPEN],
    ['needs a failed job', file({ job: 'needs: build\nif: needs.build.result == \'failure\'', jobs: other('build') }), OPEN],
    ['needs a job that waits for a label', file({ job: 'needs: gate', jobs: other('gate', 'if: contains(github.event.pull_request.labels.*.name, \'review\')') }), OPEN],
    ['needs a called file', file({ job: 'needs: ci', jobs: 'ci:\n  uses: ./.github/workflows/ci.yml' }), OPEN],
    ['an environment', file({ job: 'environment: production' }), OPEN],
    ['an environment one job back', file({ job: 'needs: gate', jobs: other('gate', 'environment: approval') }), OPEN],
    ['an environment before a job that always runs', file({ job: 'needs: gate\nif: always()', jobs: other('gate', 'environment: approval') }), OPEN],
    ['an environment two jobs back', file({ job: 'needs: mid', jobs: `${other('gate', 'environment: approval')}\n${other('mid', 'needs: gate')}` }), OPEN],
    ['an environment from an expression', file({ job: 'environment: "${{ github.event.pull_request.draft && \'x\' || \'\' }}"' }), OPEN],
    ['a plain matrix', file({ job: 'strategy: { matrix: { a: [1, 2, 3] } }' }), ALL],
    ['a matrix from another job', file({ job: 'needs: list\nstrategy: { matrix: { a: "${{ fromJSON(needs.list.outputs.a) }}" } }', jobs: other('list', 'outputs: { a: "${{ steps.s.outputs.a }}" }') }), OPEN],
    ['a matrix that leaves values out', file({ job: 'strategy: { matrix: { a: [1], exclude: [{ a: 1 }] } }' }), OPEN],
    ['a matrix whose jobs share a group', file({ job: 'strategy: { matrix: { focus: [bugs, style] } }\nconcurrency: { group: "r-${{ github.event.pull_request.number }}", cancel-in-progress: true }' }), OPEN],
    ['a group on the job', file({ job: 'concurrency: { group: "r-${{ github.ref }}", cancel-in-progress: true }' }), ALL],
    ['a group on the workflow', file({ root: 'concurrency: { group: "${{ github.workflow }}", cancel-in-progress: true }' }), ALL],
    ['the same group on the workflow and the job', file({ root: 'concurrency: { group: "r-${{ github.ref }}", cancel-in-progress: true }', job: 'concurrency: { group: "r-${{ github.ref }}", cancel-in-progress: true }' }), OPEN],
    ['a time limit of zero', file({ job: 'timeout-minutes: 0' }), OPEN],
  ],
  'files that GitHub’s rules do not accept': [
    ['secrets in the condition of a job', file({ job: 'if: secrets.T != \'\'' }), 'refused'],
    ['env in the condition of a job', file({ root: 'env: { ON: true }', job: 'if: env.ON == \'true\'' }), 'refused'],
    ['double quotes in an expression', file({ job: 'if: github.event.action == "opened"' }), 'refused'],
    ['an unknown function', file({ job: 'if: foo(github.actor)' }), 'refused'],
    ['a function that only JavaScript knows', file({ job: 'if: constructor(1)' }), OPEN],
    ['an expression without an end', file({ job: 'name: "${{ github.actor"' }), 'refused'],
    ['needs a job that does not exist', file({ job: 'needs: [nope]' }), 'refused'],
    ['two jobs that need each other', file({ job: 'needs: b', jobs: other('b', 'needs: review') }), 'refused'],
    ['an unknown key at the top', file({ root: 'x: &a { runs-on: ubuntu-latest }' }), 'refused'],
    ['need', file({ job: 'need: build' }), 'refused'],
    ['If', file({ job: 'If: github.event.pull_request.draft == false' }), 'refused'],
    ['permission', file({ job: 'permission: { contents: read }' }), 'refused'],
    ['timeout_minutes', file({ job: 'timeout_minutes: 10' }), 'refused'],
    ['timeout-minutes: ten', file({ job: 'timeout-minutes: ten' }), 'refused'],
    ['timeout_minutes on a step', file({ step: 'timeout_minutes: 5' }), 'refused'],
    ['continue_on_error on a step', file({ step: 'continue_on_error: true' }), 'refused'],
    ['withs', file().replace('        with:', '        withs:'), 'refused'],
    ['env as a list', file({ job: 'env: [A]' }), 'refused'],
    ['defaults with a wrong key', file({ root: 'defaults: { shell: bash }' }), 'refused'],
    ['matrixx', file({ job: 'strategy: { matrixx: { a: [1] } }' }), 'refused'],
    ['pull_requests in permissions', file({ permissions: 'permissions: { pull_requests: write, id-token: write }' }), 'refused'],
    ['contents: yes', file({ permissions: 'permissions: { contents: yes, id-token: write }' }), 'refused'],
    ['cancel_in_progress', file({ job: 'concurrency: { group: a, cancel_in_progress: true }' }), 'refused'],
    ['type instead of types', file({ on: 'pull_request: { type: [opened] }' }), 'refused'],
    ['branch instead of branches', file({ on: 'pull_request: { branch: main }' }), 'refused'],
    ['draft: false as a filter', file({ on: 'pull_request: { draft: false }' }), 'refused'],
    ['a type that does not exist', file({ on: 'pull_request: { types: [open] }' }), 'refused'],
    ['a wrong type for another event', file({ on: 'pull_request:\nissues: { types: [open] }' }), 'refused'],
    ['an event that does not exist', file({ on: 'pull_requests:' }), 'refused'],
    ['a schedule that is not a schedule', file({ on: 'pull_request:\nschedule: [{ cron: every day }]' }), 'refused'],
    ['steps as a map', 'on: pull_request\njobs:\n  review:\n    runs-on: x\n    steps:\n      uses: anthropics/claude-code-action@v1\n', 'refused'],
    ['uses and run together', file({ step: 'run: echo hi' }), 'refused'],
    ['another job without runs-on', file({ jobs: 'b:\n  steps: [{ run: "true" }]' }), 'refused'],
    ['an empty job', file({ jobs: 'b:' }), 'refused'],
    ['a job name with a dot', file().replace('  review:', '  re.view:'), 'refused'],
    ['a step without uses or run', file({ jobs: 'b:\n  runs-on: x\n  steps: [{ name: nothing }]' }), 'refused'],
    ['two steps with one id', file({ jobs: 'b:\n  runs-on: x\n  steps: [{ id: a, run: "true" }, { id: a, run: "true" }]' }), 'refused'],
    ['no jobs', 'name: Notes\n', 'refused'],
  ],
  'Claude’s action': [
    ['no prompt', file({ inputs: '' }), NEVER],
    ['no prompt, and every bot allowed', file({ inputs: 'allowed_bots: \'*\'' }), NEVER],
    ['no prompt, and a mention in the condition', file({ inputs: '', job: 'if: contains(github.event.pull_request.body, \'@claude\')' }), NEVER],
    ['an empty prompt', file({ inputs: 'prompt: ""' }), NEVER],
    ['no prompt, but track_progress', file({ inputs: 'track_progress: true' }), OPEN],
    ['a prompt from another step', file({ inputs: 'prompt: ${{ steps.p.outputs.text }}' }), OPEN],
    ['a prompt from a variable', file({ inputs: 'prompt: ${{ vars.PROMPT }}' }), OPEN],
    ['a prompt with an expression in it', file({ inputs: 'prompt: Review ${{ github.event.pull_request.number }}' }), ALL],
    ['track_progress with a prompt', file({ inputs: `${PROMPT}\ntrack_progress: true` }), 'yes yes yes yes'],
    ['track_progress from an expression', file({ inputs: `${PROMPT}\ntrack_progress: \${{ vars.TRACK }}` }), ALL],
    ['track_progress with another token', file({ inputs: `${PROMPT}\ntrack_progress: true\ngithub_token: \${{ secrets.GITHUB_TOKEN }}` }), ALL],
    ['no id-token', file({ permissions: 'permissions: { contents: read }' }), NEVER],
    ['no permissions at all', file({ permissions: '' }), NEVER],
    ['read-all', file({ permissions: 'permissions: read-all' }), NEVER],
    ['write-all', file({ permissions: 'permissions: write-all' }), ALL],
    ['id-token for the whole workflow', file({ root: 'permissions: { id-token: write }', permissions: '' }), ALL],
    ['id-token for the workflow, but not for the job', file({ root: 'permissions: { id-token: write }', permissions: 'permissions: { contents: read }' }), NEVER],
    ['another GitHub token', file({ permissions: '', inputs: `${PROMPT}\ngithub_token: \${{ secrets.GITHUB_TOKEN }}` }), ALL],
    ['no login for Claude', file({ login: '' }), OPEN],
    ['a cloud login that is off', file({ login: 'use_bedrock: \'false\'' }), OPEN],
    ['a cloud login', file({ login: 'use_bedrock: \'true\'' }), ALL],
    ['a login from the environment', file({ login: '', job: 'env: { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" }' }), ALL],
    ['half of a federation login', file({ login: 'anthropic_federation_rule_id: fdrl_x' }), OPEN],
    ['a setting that version 1 does not have', file({ inputs: `${PROMPT}\nmodel: opus` }), OPEN],
    ['the old name of the prompt', file({ inputs: 'direct_prompt: Review this pull request.' }), OPEN],
    ['version 1.0.8', file({ uses: 'anthropics/claude-code-action@v1.0.8' }), ALL],
    ['a commit of version 1', file({ uses: 'anthropics/claude-code-action@c3d45e8e941e1b2ad7b278c57482d9c5bf1f35b3 # v1.0.99' }), ALL],
    ['a commit without a version', file({ uses: 'anthropics/claude-code-action@c3d45e8e941e1b2ad7b278c57482d9c5bf1f35b3' }), OPEN],
    ['the beta', file({ uses: 'anthropics/claude-code-action@beta' }), OPEN],
    ['the main branch', file({ uses: 'anthropics/claude-code-action@main' }), OPEN],
    ['a copy of the action', file({ uses: 'acme/claude-code-action@v1' }), 'no-claude'],
    ['the base action', file({ uses: 'anthropics/claude-code-base-action@beta' }), 'no-claude'],
    ['the base action in the main repository', file({ uses: 'anthropics/claude-code-action/base-action@v1' }), 'no-claude'],
    ['Claude Code in a script', 'on: pull_request\njobs:\n  review:\n    runs-on: x\n    steps:\n      - run: claude -p "review this pull request"\n', 'no-claude'],
    ['a local action', file({ uses: './.github/actions/review' }), 'no-claude'],
    ['a called file', 'on: pull_request\njobs:\n  review:\n    uses: acme/ci/.github/workflows/claude.yml@v1\n', 'no-claude'],
    ['a called file beside our own job', file({ jobs: 'other:\n  uses: ./.github/workflows/claude-extra.yml' }), ALL],
    ['one job for pull requests and one for comments', file({ on: `${types('opened')}\nissue_comment: { types: [created] }`, job: 'if: github.event_name == \'pull_request\'', jobs: `ask:\n  runs-on: x\n  permissions: { id-token: write }\n  if: contains(github.event.comment.body, '@claude')\n  steps:\n    - uses: anthropics/claude-code-action@v1\n      with: { ${LOGIN.replace(/\$.*/, '"$&"')} }` }), 'yes no yes perhaps'],
  ],
  'the review plugin': [
    ['as Anthropic writes it', file({ on: OPEN_AND_PUSH, inputs: plugin() }), 'yes perhaps no yes'],
    ['from the older marketplace', file({ inputs: plugin({ name: 'code-review@claude-code-plugins', source: 'https://github.com/anthropics/claude-code.git' }) }), 'yes perhaps no yes'],
    ['without --comment', file({ on: OPEN_AND_PUSH, inputs: plugin({ comment: '' }) }), 'yes yes no no'],
    ['without the tool for comments', file({ inputs: plugin({ tool: '' }) }), 'yes perhaps no perhaps'],
    ['with the tool in a comment line', file({ inputs: plugin({ tool: 'claude_args: |\n  # --allowedTools mcp__github_inline_comment__create_inline_comment\n  --max-turns 5' }) }), 'yes perhaps no perhaps'],
    ['with tools from a variable', file({ inputs: plugin({ tool: 'claude_args: --allowedTools mcp__github_inline_comment__create_inline_comment ${{ vars.MORE }}' }) }), 'yes perhaps no perhaps'],
    ['with that tool also denied', file({ inputs: plugin({ tool: 'claude_args: --allowedTools mcp__github_inline_comment__create_inline_comment --disallowedTools mcp__github_inline_comment__create_inline_comment' }) }), 'yes perhaps no perhaps'],
    ['on pushes only', file({ on: types('synchronize'), inputs: plugin() }), 'no perhaps no yes'],
    ['with more words after it', file({ inputs: plugin({ after: ' Also review again after a push.' }) }), 'yes perhaps perhaps perhaps'],
    ['with track_progress', file({ inputs: plugin({ more: 'track_progress: true' }) }), 'yes perhaps perhaps yes'],
    ['with another GitHub token', file({ inputs: plugin({ more: 'github_token: ${{ secrets.GITHUB_TOKEN }}' }) }), 'yes perhaps no perhaps'],
    ['with settings of its own', file({ inputs: plugin({ more: 'settings: .github/claude.json' }) }), 'yes perhaps no perhaps'],
    ['that nobody installed', file({ inputs: 'prompt: "/code-review:code-review --comment"' }), OPEN],
    ['on a comment only', file({ on: 'issue_comment: { types: [created] }', inputs: plugin() }), 'idle'],
  ],
}
