/** The version and the day that every fact in the guide is from. */
export const READ_ON = '24 December 2026'
export const ACTION_VERSION = '1.0.298'

/** Links point to one version, because this code changes. */
const ACTION = 'https://github.com/anthropics/claude-code-action/blob/bbf0250c9672175517039bce8e01e0ec1dfc7b23'
const DOCS = 'https://code.claude.com/docs/en'

export const SOURCES = {
  plugin: 'https://github.com/anthropics/claude-plugins-official/blob/9780cf407f5593727b668bae95a0c4ae2e0de1ae/plugins/code-review/commands/code-review.md',
  hiddenLog: `${ACTION}/docs/security.md#%EF%B8%8F-full-output-security-warning`,
  quickSetup: `${DOCS}/github-actions#quick-setup`,
  manualSetup: `${DOCS}/github-actions#manual-setup`,
  mentions: `${DOCS}/github-actions#respond-to-@claude-mentions`,
  whoCanStart: `${DOCS}/github-actions#who-can-trigger-runs`,
  modes: `${DOCS}/github-actions#interactive-and-automation-modes`,
  example: `${DOCS}/github-actions#run-a-skill`,
  token: `${DOCS}/authentication#generate-a-long-lived-token`,
  lineComments: `${ACTION}/src/mcp/install-mcp-server.ts#L156-L166`,
  promptOnComment: `${ACTION}/src/modes/detector.ts#L33-L48`,
  noPrompt: `${ACTION}/src/entrypoints/run.ts#L301-L314`,
  githubLogin: `${ACTION}/src/github/token.ts#L55-L66`,
  changedFile: `${ACTION}/src/github/token.ts#L128-L136`,
  forks: `${ACTION}/docs/security.md#pull-requests-from-forks`,
  migration: `${ACTION}/docs/migration-guide.md`,
  push: 'https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request',
  concurrency: 'https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency',
  parser: 'https://github.com/actions/languageservices/tree/main/workflow-parser',
}

const TYPES = '    types: [opened, synchronize, ready_for_review, reopened]'

const PLUGIN = `          prompt: "/code-review:code-review --comment \${{ github.repository }}/pull/\${{ github.event.pull_request.number }}"
          claude_args: '--allowedTools "mcp__github_inline_comment__create_inline_comment"'`

const START = `on:
  pull_request:
${TYPES}

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
      issues: read
      id-token: write`

/** Lines to copy, with the indent that they have in the file. */
export const LINES = {
  plugin: PLUGIN,

  ownPrompt: `          prompt: |
            Review pull request \${{ github.event.pull_request.number }} for bugs.
            Read the change with \`gh pr diff\`, and post what you find with \`gh pr comment\`.
          claude_args: '--allowedTools "Bash(gh pr comment:*),Bash(gh pr diff:*),Bash(gh pr view:*)"'`,

  types: TYPES,

  /** Only to compare with, because a file has these lines once. */
  start: START,

  whole: `name: Claude review
${START}
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 1
      - uses: anthropics/claude-code-action@v1
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          plugin_marketplaces: "https://github.com/anthropics/claude-plugins-official.git"
          plugins: "code-review@claude-plugins-official"
${PLUGIN}`,
}
