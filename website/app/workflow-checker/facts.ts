/** What we read, when, and in which version. The page shows all of this beside the answers. */
export const READ_ON = '24 December 2026'
export const ACTION_VERSION = 'v1.0.298'
export const PLUGIN_COMMIT = '9780cf407f5593727b668bae95a0c4ae2e0de1ae'

/** Links point to one version, because this code changes. */
const ACTION = 'https://github.com/anthropics/claude-code-action/blob/bbf0250c9672175517039bce8e01e0ec1dfc7b23'
const EVENTS = 'https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows'
const SYNTAX = 'https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax'

export const SOURCES = {
  prompt: { title: 'Action: what starts Claude', href: `${ACTION}/src/modes/detector.ts#L63-L80` },
  trigger: { title: 'Action: a run without a prompt', href: `${ACTION}/src/entrypoints/run.ts#L301-L314` },
  githubLogin: { title: 'Action: login to GitHub', href: `${ACTION}/src/github/token.ts#L55-L66` },
  claudeLogin: { title: 'Action: login to Claude', href: `${ACTION}/base-action/src/validate-env.ts` },
  inputs: { title: 'Action: its settings', href: `${ACTION}/action.yml` },
  eventNames: { title: 'Action: events it accepts', href: `${ACTION}/src/github/context.ts#L250-L252` },
  progress: { title: 'Action: the progress comment', href: `${ACTION}/src/modes/tag/index.ts#L58-L60` },
  lineComments: { title: 'Action: comments on lines', href: `${ACTION}/src/mcp/install-mcp-server.ts#L156-L166` },
  forks: { title: 'Action: forks', href: `${ACTION}/docs/security.md#pull-requests-from-forks` },
  bots: { title: 'Action: bots', href: `${ACTION}/src/github/validation/actor.ts#L78-L92` },
  changedFile: { title: 'Action: a changed workflow file', href: `${ACTION}/src/github/token.ts#L123-L132` },
  plugin: { title: 'Anthropic’s review plugin', href: `https://github.com/anthropics/claude-plugins-official/blob/${PLUGIN_COMMIT}/plugins/code-review/commands/code-review.md` },
  pullRequest: { title: 'GitHub: pull_request', href: `${EVENTS}#pull_request` },
  filters: { title: 'GitHub: filters', href: `${SYNTAX}#filter-pattern-cheat-sheet` },
  conditions: { title: 'GitHub: conditions', href: `${SYNTAX}#jobsjob_idif` },
  concurrency: { title: 'GitHub: concurrency', href: 'https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency' },
  parser: { title: 'GitHub’s parser, 0.3.62', href: 'https://github.com/actions/languageservices/tree/main/workflow-parser' },
} as const

export type SourceId = keyof typeof SOURCES

/** The page does not check these. They are the same for every file that uses this version of the action. */
export const NOT_CHECKED: { topic: string, text: string, source: SourceId }[] = [
  { topic: 'Pull requests from forks', text: 'By default, the action does not review them. Read its warning before you set `allow_fork_prs`.', source: 'forks' },
  { topic: 'Bots', text: 'The run of a bot fails, unless `allowed_bots` names it. Without a prompt, nothing happens.', source: 'bots' },
  { topic: 'Comments', text: 'Without a prompt, Claude answers when a person with write access mentions `@claude`. Your own conditions can change that.', source: 'prompt' },
  { topic: 'Two runs at the same time', text: 'Without `concurrency`, both go on and you pay for both. With it, a new run can stop an old one.', source: 'concurrency' },
  { topic: 'A pull request that changes this file', text: 'The action skips it when Claude logs in to GitHub by itself. It works again after the merge.', source: 'changedFile' },
]
