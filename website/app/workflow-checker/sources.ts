/** Where each rule comes from. All pages were read on 24 December 2026. */
export const CHECKED_ON = '24 December 2026'

const DOCS = 'https://code.claude.com/docs/en'
const ACTION = 'https://github.com/anthropics/claude-code-action/blob/main'
const GITHUB = 'https://docs.github.com/en/actions'

export const SOURCES = {
  reviewWorkflow: { title: 'Claude review workflow', href: `${DOCS}/github-actions#run-a-skill` },
  reviewPlugin: { title: 'Review plugin, step 1', href: 'https://github.com/anthropics/claude-plugins-official/blob/main/plugins/code-review/commands/code-review.md' },
  builtInReview: { title: 'The /code-review command', href: `${DOCS}/code-review-local` },
  whoCanTrigger: { title: 'Who can trigger runs', href: `${DOCS}/github-actions#who-can-trigger-runs` },
  modes: { title: 'Interactive and automation modes', href: `${DOCS}/github-actions#interactive-and-automation-modes` },
  setup: { title: 'Claude GitHub Actions setup', href: `${DOCS}/github-actions#manual-setup` },
  costs: { title: 'Manage costs', href: `${DOCS}/github-actions#manage-costs` },
  longToken: { title: 'Long-lived token', href: `${DOCS}/authentication#generate-a-long-lived-token` },
  loginOrder: { title: 'Which login wins', href: `${DOCS}/authentication#authentication-precedence` },
  loginCheck: { title: 'Action source: login check', href: `${ACTION}/base-action/src/validate-env.ts` },
  forks: { title: 'Pull requests from forks', href: `${ACTION}/docs/security.md#pull-requests-from-forks` },
  accessControl: { title: 'Access control', href: `${ACTION}/docs/security.md#access-control` },
  unsafeCheckout: { title: 'Using pull_request_target', href: `${ACTION}/docs/security.md#using-this-action-with-pull_request_target-or-workflow_run` },
  runningCode: { title: 'Running code from pull requests', href: `${ACTION}/docs/security.md#running-code-from-pull-requests` },
  githubToken: { title: 'Action source: GitHub login', href: `${ACTION}/src/github/token.ts` },
  trigger: { title: 'Action source: trigger check', href: `${ACTION}/src/github/validation/trigger.ts` },
  eventNames: { title: 'Action source: event names', href: `${ACTION}/src/github/context.ts` },
  inlineTool: { title: 'Action source: comment tools', href: `${ACTION}/src/mcp/install-mcp-server.ts` },
  stickyComment: { title: 'Action source: one comment', href: `${ACTION}/src/github/operations/comments/create-initial.ts` },
  migration: { title: 'Moving from v0 to v1', href: `${ACTION}/docs/migration-guide.md` },
  actionInputs: { title: 'Action inputs', href: `${ACTION}/action.yml` },
  securityReview: { title: 'Security review action', href: 'https://github.com/anthropics/claude-code-security-review' },
  pullRequestEvent: { title: 'GitHub: pull_request', href: `${GITHUB}/reference/workflows-and-actions/events-that-trigger-workflows#pull_request` },
  pullRequestTarget: { title: 'GitHub: pull_request_target', href: `${GITHUB}/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target` },
  forkSecrets: { title: 'GitHub: forks get no secrets', href: `${GITHUB}/reference/workflows-and-actions/events-that-trigger-workflows#workflows-in-forked-repositories` },
  issueComment: { title: 'GitHub: issue_comment', href: `${GITHUB}/reference/workflows-and-actions/events-that-trigger-workflows#issue_comment` },
  permissions: { title: 'GitHub: permissions', href: `${GITHUB}/reference/workflows-and-actions/workflow-syntax#permissions` },
  timeout: { title: 'GitHub: timeout-minutes', href: `${GITHUB}/reference/workflows-and-actions/workflow-syntax#jobsjob_idtimeout-minutes` },
  environments: { title: 'GitHub: environments', href: `${GITHUB}/reference/workflows-and-actions/deployments-and-environments#required-reviewers` },
  concurrency: { title: 'GitHub: concurrency', href: `${GITHUB}/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency` },
  secrets: { title: 'GitHub: secrets', href: `${GITHUB}/how-tos/write-workflows/choose-what-workflows-do/use-secrets` },
} as const

export type SourceId = keyof typeof SOURCES
