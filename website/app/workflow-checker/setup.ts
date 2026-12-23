import type { MomentAnswer } from './moments.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { isReview, promptOf, reachedAt, reviewCommand, tracksProgress } from './moments.ts'
import { environmentOf, isMapping, stepsOf } from './workflow.ts'

/** `broken` stops the review or is unsafe. `change` is worth a look. `unknown` is outside this file. */
export type Level = 'broken' | 'change' | 'unknown' | 'good'

export interface SetupAnswer {
  id: string
  topic: string
  level: Level
  text: string
  source: SourceId
}

export const INLINE_TOOL = 'mcp__github_inline_comment__create_inline_comment'

const JOB_TOKEN = /secrets\.GITHUB_TOKEN\b|github\.token\b/i

/** A careful workflow gives Claude no write access, and lets a second job post the result. */
function anotherJobPosts(workflow: Workflow, claude: ClaudeStep): boolean {
  return Object.entries(workflow.jobs).some(([id, job]) => {
    const granted = permissionsOf(workflow, job)
    return id !== claude.jobId && [job.needs ?? []].flat().includes(claude.jobId) && ['pull-requests', 'issues'].some(scope => access(granted, scope) === 'write')
  })
}

/** Claude posts by itself, with the token of the job, and the job may not write. Structured output is posted by another step. */
export function cannotPost(workflow: Workflow, claude: ClaudeStep): boolean {
  const granted = permissionsOf(workflow, claude.job)
  const args = claude.inputs.claude_args ?? ''
  const posts = tracksProgress(claude) || claude.version === 'beta' || !promptOf(claude) || /mcp__github_inline_comment|gh pr (?:comment|review)|--comment\b/.test(`${promptOf(claude)} ${args}`)
  return claude.kind === 'action'
    && JOB_TOKEN.test(claude.inputs.github_token ?? '')
    && posts
    && !anotherJobPosts(workflow, claude)
    && !args.includes('--json-schema')
    && granted.kind !== 'unset'
    && !['pull-requests', 'issues'].some(scope => access(granted, scope) === 'write')
}

export type Permissions = { kind: 'unset' } | { kind: 'all', access: 'write' | 'read' } | { kind: 'listed', scopes: Record<string, string> }

export function permissionsOf(workflow: Workflow, job: Mapping): Permissions {
  const value = job.permissions ?? workflow.root.permissions
  if (value === undefined || value === null)
    return { kind: 'unset' }
  if (value === 'write-all' || value === 'read-all')
    return { kind: 'all', access: value === 'write-all' ? 'write' : 'read' }
  return { kind: 'listed', scopes: isMapping(value) ? Object.fromEntries(Object.entries(value).map(([scope, access]) => [scope, String(access)])) : {} }
}

function access(permissions: Permissions, scope: string): string {
  if (permissions.kind === 'all')
    return permissions.access
  // GitHub never gives `id-token` unless the file asks for it.
  return permissions.kind === 'unset' ? (scope === 'id-token' ? 'none' : 'default') : permissions.scopes[scope] ?? 'none'
}

export function usesClaudeApp(claude: ClaudeStep): boolean {
  return claude.kind === 'action' && !claude.inputs.github_token?.trim()
}

export function needsIdToken(workflow: Workflow, claude: ClaudeStep): boolean {
  return usesClaudeApp(claude) && access(permissionsOf(workflow, claude.job), 'id-token') !== 'write'
}

const HARD_CODED_KEY = /\bsk-ant-[\w-]{8,}/

export function hasHardCodedKey(workflow: Workflow): boolean {
  return HARD_CODED_KEY.test(workflow.text)
}

function login(workflow: Workflow, claude: ClaudeStep): SetupAnswer {
  const base = { id: 'login', topic: 'Who pays' }
  const { inputs } = claude
  const env = environmentOf(workflow, claude)
  const key = inputs.anthropic_api_key ?? inputs['claude-api-key'] ?? env.ANTHROPIC_API_KEY
  const token = inputs.claude_code_oauth_token ?? env.CLAUDE_CODE_OAUTH_TOKEN
  const isOn = (input: string, variable: string) => inputs[input]?.toLowerCase() === 'true' || ['1', 'true'].includes(env[variable] ?? '')

  if (hasHardCodedKey(workflow))
    return { ...base, level: 'broken', text: 'An API key is written in this file. Everyone who can read the file can use it. Delete the key in the Claude Console now, then save a new one as a GitHub secret.', source: 'secrets' }
  if (isOn('use_bedrock', 'CLAUDE_CODE_USE_BEDROCK') || isOn('use_vertex', 'CLAUDE_CODE_USE_VERTEX') || isOn('use_foundry', 'CLAUDE_CODE_USE_FOUNDRY'))
    return { ...base, level: 'good', text: 'Your cloud provider bills you for each run.', source: 'setup' }
  if (inputs.anthropic_federation_rule_id)
    return { ...base, level: 'good', text: 'Your Claude Console account. GitHub proves who it is, so no key is stored.', source: 'setup' }
  // A file that checks which one is set already makes the choice.
  if (key && token && [key, token].some(value => /[=&|]/.test(value)))
    return { ...base, level: 'good', text: 'A Claude plan or an API key. This file picks one of the two.', source: 'loginOrder' }
  if (key && token)
    return { ...base, level: 'change', text: 'This file passes an API key and a plan token. When both have a value, the API key wins and you pay for each run. Remove the one you do not want.', source: 'loginOrder' }
  if (token)
    return { ...base, level: 'good', text: 'A Claude plan. Each run uses the limits of the person who made the token. The token stops after one year.', source: 'longToken' }
  if (key)
    return { ...base, level: 'good', text: 'An API key. You pay for each run. A Claude plan token also works here.', source: 'setup' }
  if (claude.kind === 'cli')
    return { ...base, level: 'unknown', text: 'We found no login in this file. Claude needs an API key or a plan token, unless the machine already has one.', source: 'longToken' }
  return { ...base, level: 'broken', text: 'We found no login. Claude needs an API key or a plan token. Without one, the run ends with an error.', source: 'loginCheck' }
}

/** Steps that change code or call `gh` for reasons of their own. We do not know what they need. */
function hasOtherWork(claude: ClaudeStep): boolean {
  return stepsOf(claude.job).some((step, index) => index !== claude.index && (typeof step.run === 'string' || (typeof step.uses === 'string' && !step.uses.startsWith('actions/checkout@'))))
}

function permissions(workflow: Workflow, claude: ClaudeStep, runsOnItsOwn: boolean): SetupAnswer {
  const base = { id: 'permissions', topic: 'What it may do', source: 'permissions' as const }
  const granted = permissionsOf(workflow, claude.job)
  if (needsIdToken(workflow, claude))
    return { ...base, level: 'broken', text: 'Claude cannot log in to GitHub, so the run fails. The job needs `id-token: write`.', source: 'githubToken' }
  if (cannotPost(workflow, claude))
    return { ...base, level: 'broken', text: 'Claude can read, but it cannot post a comment. With this `github_token`, the job needs `pull-requests: write`.' }
  if (granted.kind === 'unset')
    return { ...base, level: 'change', text: 'The file does not say. The job gets whatever your repository gives by default, and that can be write access to everything.' }
  if (granted.kind === 'all' && granted.access === 'write')
    return { ...base, level: 'change', text: 'Everything. `write-all` gives this job write access to every part of the repository. A review needs far less.' }
  if (access(granted, 'contents') === 'write' && runsOnItsOwn && promptOf(claude) && !hasOtherWork(claude))
    return { ...base, level: 'change', text: 'This job can push code. A review only has to read it, so `contents: read` is enough.', source: 'reviewWorkflow' }
  if (usesClaudeApp(claude))
    return { ...base, level: 'good', text: 'The `permissions` block limits the job. Claude itself works as the Claude app, which can write to code, issues and pull requests.', source: 'setup' }
  if (claude.kind === 'action' && !JOB_TOKEN.test(claude.inputs.github_token ?? ''))
    return { ...base, level: 'good', text: 'The `permissions` block limits the job. Claude works with the token in `github_token`, which has limits of its own.' }
  return { ...base, level: 'good', text: 'Only what the `permissions` block lists.' }
}

export function hasTimeout(claude: ClaudeStep): boolean {
  return [claude.job['timeout-minutes'], claude.step['timeout-minutes'], claude.version === 'beta' ? claude.inputs.timeout_minutes : undefined].some(minutes => minutes !== undefined)
}

function timeout(claude: ClaudeStep): SetupAnswer {
  const minutes = claude.step['timeout-minutes'] ?? claude.job['timeout-minutes']
  return {
    id: 'timeout',
    topic: 'A run that gets stuck',
    source: 'timeout',
    ...hasTimeout(claude)
      ? { level: 'good', text: typeof minutes === 'number' ? `GitHub stops it after ${minutes} minutes.` : 'This file sets a time limit.' }
      : { level: 'change', text: 'It can run for 6 hours before GitHub stops it. Set a time limit.' },
  }
}

export function hasConcurrency(workflow: Workflow, claude: ClaudeStep): boolean {
  return workflow.root.concurrency !== undefined || claude.job.concurrency !== undefined
}

function concurrency(workflow: Workflow, claude: ClaudeStep, moments: MomentAnswer[]): SetupAnswer | undefined {
  const base = { id: 'concurrency', topic: 'Two pushes close together', source: 'concurrency' as const }
  const pushed = moments.find(({ id }) => id === 'pushed')!.outcome
  if (!hasConcurrency(workflow, claude)) {
    return pushed === 'no' || pushed === 'waits' || !isReview(workflow, claude)
      ? undefined
      : { ...base, level: 'change', text: 'Both runs go on at the same time. You pay for a run on code that is already old.' }
  }
  const setting = claude.job.concurrency ?? workflow.root.concurrency
  const group = isMapping(setting) ? String(setting.group ?? '') : String(setting)
  const cancels = isMapping(setting) ? String(setting['cancel-in-progress'] ?? 'false') : 'false'
  const isWholeWorkflow = claude.job.concurrency === undefined
  const listensToComments = ['issue_comment', 'pull_request_review_comment'].some(event => workflow.events[event])
  if (isWholeWorkflow && listensToComments && cancels === 'true') {
    // On a comment, `github.ref` is the default branch, and only `issue.number` names the pull request.
    if (!/event\.issue\.number|run_id|comment\.id|event_name/.test(group))
      return { ...base, level: 'change', text: 'All comments share one group, so a comment on one pull request can stop a run on another. Add `github.event.issue.number` to the group.', source: 'issueComment' }
    if (!/run_id|comment\.id|event_name/.test(group))
      return { ...base, level: 'change', text: 'The old run stops. But any new comment on the pull request also stops a review that is still going, because comments share the group.' }
  }
  if (pushed === 'no' || pushed === 'waits')
    return undefined
  return cancels === 'false'
    ? { ...base, level: 'change', text: 'The second run waits until the first one ends. Set `cancel-in-progress: true` to stop the old one.' }
    : { ...base, level: 'good', text: cancels === 'true' ? 'The old run stops and the new one starts.' : 'This file decides which old runs to stop.' }
}

export function allowsInlineComments(claude: ClaudeStep): boolean {
  return /mcp__github(?:_inline_comment)?(?:__|\b)/.test((claude.inputs.claude_args ?? '').replace(/^\s*#.*$/gm, '')) || /mcp__github(?:_inline_comment)?__/.test(claude.inputs.allowed_tools ?? '')
}

function placeOfReview(workflow: Workflow, claude: ClaudeStep, moments: MomentAnswer[]): SetupAnswer | undefined {
  const base: { id: string, topic: string, source: SourceId } = { id: 'place', topic: 'Where you read it', source: 'modes' }
  const isAlone = moments.some(({ id, outcome }) => id !== 'comment' && (outcome === 'runs' || outcome === 'maybe'))
  if (claude.kind !== 'action' || claude.version === 'beta' || !promptOf(claude) || !isAlone || !isReview(workflow, claude))
    return undefined
  const prompt = promptOf(claude)
  const isSticky = claude.inputs.use_sticky_comment?.toLowerCase() === 'true'
  if (reviewCommand(prompt) === 'plugin' && !tracksProgress(claude)) {
    if (!prompt.includes('--comment'))
      return { ...base, level: 'broken', text: 'Only in the log of the run. The plugin posts nothing on the pull request unless the prompt has `--comment`.', source: 'reviewWorkflow' }
    if (!allowsInlineComments(claude))
      return { ...base, level: 'broken', text: 'A clean review shows up, but findings may not. The action turns on line comments only when `claude_args` names that tool.', source: 'reviewWorkflow' }
    return { ...base, level: 'good', text: 'On the lines with a finding. A clean review leaves one short comment.', source: 'reviewWorkflow' }
  }
  if (tracksProgress(claude)) {
    return isSticky && usesClaudeApp(claude)
      ? { ...base, level: 'good', text: 'In one comment that Claude updates on every run.', source: 'stickyComment' }
      : { ...base, level: 'good', text: 'In a new comment for every run. Add `use_sticky_comment: true` to keep one.', source: 'stickyComment' }
  }
  if (isSticky)
    return { ...base, level: 'change', text: '`use_sticky_comment` does nothing here. The action reads it only with `track_progress: true`, so every run can add new comments.', source: 'stickyComment' }
  if (anotherJobPosts(workflow, claude))
    return { ...base, level: 'good', text: 'A second job in this file posts the result. Claude itself cannot write, which is a safe way to do it.', source: 'permissions' }
  if (allowsInlineComments(claude))
    return { ...base, level: 'good', text: 'On the lines with a finding. Every run can add new comments.', source: 'inlineTool' }
  if (claude.inputs.claude_args?.includes('--json-schema'))
    return { ...base, level: 'good', text: 'Another step in this file posts the result. Claude only hands it over.', source: 'actionInputs' }
  if (/gh pr (?:comment|review)|gh api/.test(`${prompt} ${claude.inputs.claude_args ?? ''}`))
    return { ...base, level: 'good', text: 'Where your prompt tells Claude to post. Every run can add a new comment.' }
  return { ...base, level: 'unknown', text: 'We cannot tell. With a prompt, Claude posts only when the prompt asks for it and a tool allows it. Check the pull request, not only the green tick.' }
}

const NEW_NAMES: Record<string, string> = {
  direct_prompt: 'prompt',
  override_prompt: 'prompt',
  custom_instructions: '--append-system-prompt in claude_args',
  max_turns: '--max-turns in claude_args',
  model: '--model in claude_args',
  allowed_tools: '--allowedTools in claude_args',
  disallowed_tools: '--disallowedTools in claude_args',
  mcp_config: '--mcp-config in claude_args',
  claude_env: 'env in settings',
  timeout_minutes: 'timeout-minutes on the job',
  mode: 'nothing, the action picks it',
}

export function oldInputs(claude: ClaudeStep): string[] {
  return claude.kind === 'action' && claude.version !== 'beta' ? Object.keys(NEW_NAMES).filter(name => name in claude.inputs) : []
}

function version(claude: ClaudeStep): SetupAnswer | undefined {
  const base = { id: 'version', topic: 'Version', source: 'migration' as const }
  if (claude.kind !== 'action')
    return undefined
  if (!/^anthropics\//i.test(String(claude.step.uses)))
    return { ...base, level: 'unknown', text: 'This is a copy of the action by another owner. Our answers describe Anthropic’s own version.', source: 'actionInputs' }
  const old = oldInputs(claude)
  if (old.length > 0) {
    const names = old.map(name => `\`${name}\` is now ${NEW_NAMES[name]}`).join('. ')
    const isPromptLost = !claude.inputs.prompt && (old.includes('direct_prompt') || old.includes('override_prompt'))
    return { ...base, level: isPromptLost ? 'broken' : 'change', text: `Version 1 ignores settings from the beta. ${names}.${isPromptLost ? ' Without a prompt, Claude waits for a mention and never reviews on its own.' : ''}` }
  }
  if (claude.version === 'beta')
    return { ...base, level: 'change', text: 'This is the old beta. It gets none of the newer safety rules. Move to `@v1`, and rename the settings on the way.' }
  if (claude.version === 'main')
    return { ...base, level: 'change', text: '`@main` changes without notice. Use `@v1` or a fixed commit.', source: 'actionInputs' }
  return claude.version === 'v1'
    ? undefined
    : { ...base, level: 'unknown', text: 'This file uses one fixed version. Our answers describe the newest one, so an older version can act differently, above all with forks.', source: 'forks' }
}

export function checksOutPullRequest(claude: ClaudeStep): boolean {
  return stepsOf(claude.job).slice(0, claude.index).some((step) => {
    const inputs = isMapping(step.with) ? step.with : {}
    return String(step.uses ?? '').startsWith('actions/checkout@') && inputs.path === undefined && /pull_request\.head\.|head_ref|refs\/pull|workflow_run\.head_/.test(String(inputs.ref ?? ''))
  })
}

function risks(workflow: Workflow, claude: ClaudeStep): SetupAnswer[] {
  const { inputs } = claude
  const answers: SetupAnswer[] = []
  const add = (id: string, topic: string, level: Level, text: string, source: SourceId) => answers.push({ id, topic, level, text, source })
  const fork = reachedAt(workflow, [claude], 'fork')
  if (workflow.events.pull_request_target && fork?.event.event === 'pull_request_target' && checksOutPullRequest(claude))
    add('checkout', 'Code from strangers', fork.isCertain ? 'broken' : 'change', '`pull_request_target` runs with your secrets, and this job puts the pull request’s code in the main folder first. Check out the base branch there. Put the other code in a folder of its own.', 'unsafeCheckout')
  const isOpenToAll = /\*|user\.login|github\.actor/.test(inputs.allowed_non_write_users ?? '')
  const isPullRequestOnly = reachedAt(workflow, [claude], 'opened') && !workflow.events.issues
  if (isOpenToAll && (!isPullRequestOnly || fork?.outcome === 'runs' || fork?.outcome === 'maybe'))
    add('anyone', 'Who can start it', access(permissionsOf(workflow, claude.job), 'contents') === 'read' ? 'change' : 'broken', 'Anyone on GitHub. `allowed_non_write_users` turns off the check for write access here. Anthropic calls this a serious risk, and says to use it only in a job that may do very little.', 'accessControl')
  if (inputs.allowed_bots?.includes('*'))
    add('bots', 'Which bots can start it', 'change', 'Any bot, including one that a stranger made. Name the bots you trust.', 'accessControl')
  if (inputs.show_full_output?.toLowerCase() === 'true')
    add('output', 'The log', 'change', 'It shows everything Claude reads, and that can include secrets. On a public repository, everyone can open it.', 'actionInputs')
  if (/--dangerously-skip-permissions|bypassPermissions/.test(`${inputs.claude_args ?? ''} ${inputs.settings ?? ''} ${claude.step.run ?? ''}`))
    add('bypass', 'Safety checks', 'change', 'They are off. Claude can run any command without a check. Allow only the tools that a review needs.', 'runningCode')
  return answers
}

const LEVELS: Level[] = ['broken', 'change', 'unknown', 'good']

/** One list for the whole file. When two Claude steps differ, the one with a problem is shown. */
export function answerSetup(workflow: Workflow, steps: ClaudeStep[], moments: MomentAnswer[]): SetupAnswer[] {
  const runsOnItsOwn = moments.some(({ id, outcome }) => id !== 'comment' && outcome !== 'no' && outcome !== 'waits')
  const all = steps.flatMap(claude => [
    ...risks(workflow, claude),
    version(claude),
    login(workflow, claude),
    placeOfReview(workflow, claude, moments),
    permissions(workflow, claude, runsOnItsOwn),
    concurrency(workflow, claude, moments),
    timeout(claude),
  ]).filter(answer => answer !== undefined)
  const worst = new Map<string, SetupAnswer>()
  for (const answer of all) {
    const known = worst.get(answer.id)
    if (!known || LEVELS.indexOf(answer.level) < LEVELS.indexOf(known.level))
      worst.set(answer.id, answer)
  }
  return [...worst.values()].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level))
}
