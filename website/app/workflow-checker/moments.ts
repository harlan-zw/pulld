import type { EventCase, Moment, MomentId } from './events.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { eventsFor, MOMENTS } from './events.ts'
import { isFilledIn } from './expression.ts'
import { commentsFor, stepRuns } from './workflow.ts'

/**
 * - `runs`: Claude does the work.
 * - `stops`: the job starts, then Claude is told to stop.
 * - `fails`: the job starts and ends with an error.
 * - `waits`: the job starts, and Claude does nothing without a mention.
 * - `maybe`: the file does not say enough.
 * - `no`: nothing starts.
 */
export type Outcome = 'runs' | 'maybe' | 'fails' | 'stops' | 'waits' | 'no'

export interface MomentAnswer extends Moment {
  outcome: Outcome
  text: string
  source: SourceId
  /** The answer is one that most people would want to change. */
  isGap: boolean
}

const STRONGEST: Outcome[] = ['runs', 'maybe', 'fails', 'stops', 'waits', 'no']
const DEFAULT_TYPES = ['opened', 'synchronize', 'reopened']

function list(value: unknown): string[] | undefined {
  return value === undefined || value === null ? undefined : [value].flat().map(String)
}

/** The activity types that start a workflow for one event. */
export function typesOf(event: string, filter: Mapping): string[] | undefined {
  return list(filter.types) ?? (event.startsWith('pull_request') && !event.includes('review') ? DEFAULT_TYPES : undefined)
}

export type PluginUse = 'plugin' | 'built-in' | 'none'

/** Anthropic's review plugin has a stop rule. The built-in command with a similar name does not. */
export function reviewCommand(prompt: string): PluginUse {
  if (/\/code-review:code-review\b/.test(prompt))
    return 'plugin'
  return /(?:^|\s)\/(?:code-)?review\b/.test(prompt) ? 'built-in' : 'none'
}

export function promptOf(claude: ClaudeStep): string {
  const old = claude.version === 'beta' ? claude.inputs.direct_prompt ?? claude.inputs.override_prompt : undefined
  return claude.inputs.prompt ?? old ?? ''
}

/** Some workflows use Claude for other work, such as release notes. Then there is no review to repeat. */
export function isReview(workflow: Workflow, claude: ClaudeStep): boolean {
  if (claude.kind === 'security-review')
    return true
  const words = [workflow.root.name, claude.jobId, claude.job.name, claude.step.name, claude.step.id, promptOf(claude), claude.kind === 'cli' ? claude.step.run : ''].join(' ')
  return claude.kind === 'cli' ? /\breview(?:s|er|ing)?\b[^.\n]{1,80}\b(?:pr|pull request|diff|changes?|code)\b/i.test(words) : /review|audit|security/i.test(words)
}

function isTrue(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true'
}

export function allowsForks(claude: ClaudeStep): boolean {
  return isTrue(claude.inputs.allow_fork_prs)
}

export function tracksProgress(claude: ClaudeStep): boolean {
  const value = claude.inputs.track_progress ?? ''
  return value.includes('${{') ? isFilledIn(value, eventsFor('opened', '')[0]!.scopes[0]!) === 'yes' : isTrue(value)
}

/** Claude's own account is on some lists, but it does not open pull requests by itself. */
function allowedBots(claude: ClaudeStep): string[] {
  return (claude.inputs.allowed_bots ?? '').split(',').map(name => name.trim()).filter(name => name && !/^(?:claude|github-actions)(?:\[bot\])?$/i.test(name))
}

const REPEAT_WORDS = [
  /\b(?:previous|previously|earlier|prior|last|unresolved|outstanding)\b[^.\n]{1,60}\b(?:comment|review|finding|feedback|issue|thread|suggestion)/i,
  /(?<!pre-)\bexisting\b[^.\n]{1,40}\b(?:comment|review|finding|feedback|thread)/i,
  /\balready (?:been )?(?:commented|posted|reviewed|raised|reported|flagged|addressed|resolved)\b/i,
  /\bre-?review/i,
  /\breviewed before\b/i,
  /\b(?:comments?|findings?|threads?)\b[^.\n]{1,60}\b(?:resolved?|addressed|fixed)\b/i,
]

/** Whether the prompt talks about what Claude said before. */
export function isRepeatAware(prompt: string): boolean {
  return REPEAT_WORDS.some(words => words.test(prompt))
}

/** What Claude's own action does once its step starts. */
function actionOutcome(claude: ClaudeStep, moment: MomentId, event: EventCase): Outcome {
  const { inputs } = claude
  const prompt = promptOf(claude)
  const hasPrompt = isFilledIn(prompt, event.scopes[0]!)
  const isPullRequest = event.event.startsWith('pull_request')

  if (moment === 'fork') {
    // An outsider has no write access, and a fork's pull_request run gets no secrets.
    if (event.event === 'pull_request')
      return allowsForks(claude) || claude.version === 'beta' ? 'fails' : 'stops'
    const isAllowedOutsider = Boolean(inputs.allowed_non_write_users?.trim() && inputs.github_token?.trim())
    if (!isAllowedOutsider)
      return 'fails'
    if (!allowsForks(claude))
      return 'stops'
  }
  if (moment === 'bot')
    return allowedBots(claude).length > 0 ? 'maybe' : 'fails'
  if (hasPrompt === 'no')
    return moment === 'comment' ? 'runs' : isPullRequest || event.event === 'push' ? 'waits' : 'no'
  if (reviewCommand(prompt) === 'plugin') {
    if (moment === 'draft')
      return 'stops'
    if (moment === 'pushed' || moment === 'comment')
      return isRepeatAware(prompt) || tracksProgress(claude) ? 'maybe' : 'stops'
  }
  return 'runs'
}

function claudeOutcome(claude: ClaudeStep, moment: MomentId, event: EventCase): Outcome {
  if (claude.kind === 'action')
    return actionOutcome(claude, moment, event)
  // Without Claude's own action there is no fork or bot check, only GitHub's rule about secrets.
  if ((moment === 'fork' || moment === 'bot') && event.event === 'pull_request')
    return 'fails'
  if (claude.kind === 'security-review' && moment === 'pushed' && event.event === 'pull_request' && !isTrue(claude.inputs['run-every-commit']))
    return 'stops'
  return 'runs'
}

interface Reached {
  outcome: Outcome
  /** False when a check that we cannot read stands before Claude. */
  isCertain: boolean
  claude: ClaudeStep
  event: EventCase
}

function reach(workflow: Workflow, claude: ClaudeStep, moment: MomentId): Reached[] {
  const comments = moment === 'comment' ? commentsFor(workflow, claude) : ['']
  return comments.flatMap(comment => eventsFor(moment, comment)).flatMap((event) => {
    const filter = workflow.events[event.event]
    if (!filter)
      return []
    const types = typesOf(event.event, filter)
    if (event.action && types && !types.includes(event.action))
      return []
    // A push to main is not a push to a pull request.
    if (event.event === 'push' && (list(filter.branches) ?? list(filter.tags)))
      return []
    const starts = stepRuns(workflow, claude, event.scopes)
    if (starts === 'no')
      return []
    const outcome = claudeOutcome(claude, moment, event)
    return [{ outcome: starts === 'maybe' && outcome === 'runs' ? 'maybe' : outcome, isCertain: starts === 'yes', claude, event }]
  })
}

/** The strongest thing that any Claude step does at one moment. */
export function reachedAt(workflow: Workflow, steps: ClaudeStep[], moment: MomentId): Reached | undefined {
  return steps
    .flatMap(claude => reach(workflow, claude, moment))
    .sort((a, b) => STRONGEST.indexOf(a.outcome) - STRONGEST.indexOf(b.outcome))[0]
}

interface Written { text: string, source: SourceId, isGap?: boolean }

const MAYBE = 'It depends on something that this file does not show, such as who opens it, a label or another step.'

function waitsForLabel({ events }: Workflow): boolean {
  return ['pull_request', 'pull_request_target'].some(event => events[event] && typesOf(event, events[event])?.includes('labeled'))
}

/** `branches` and `paths` make a workflow start less often. */
function onlyWhen(workflow: Workflow, event: string): string {
  const filter = workflow.events[event] ?? {}
  const branches = list(filter.branches)
  const parts = [
    branches && !branches.includes('**') && `into ${branches.map(name => `\`${name}\``).join(' or ')}`,
    (filter.paths || filter['paths-ignore']) && 'that change certain files',
  ].filter(Boolean)
  return parts.length > 0 ? ` But only for pull requests ${parts.join(' and ')}.` : ''
}

function write(workflow: Workflow, moment: MomentId, reached: Reached | undefined, outcomes: Record<MomentId, Outcome>): Written {
  const outcome = reached?.outcome ?? 'no'
  const isPlugin = reached?.claude.kind === 'action' && reviewCommand(promptOf(reached.claude)) === 'plugin'
  const isSecurityReview = reached?.claude.kind === 'security-review'
  const isTarget = reached?.event.event === 'pull_request_target'
  const phrase = reached?.claude.inputs.trigger_phrase || '@claude'

  if (outcome === 'maybe') {
    const bots = reached?.claude.kind === 'action' ? allowedBots(reached.claude) : []
    if (moment === 'bot' && bots.length > 0)
      return { text: `${bots.includes('*') ? 'Yes, for any bot' : `Only for ${bots.join(' and ')}`}. For Dependabot, save the login as a Dependabot secret too.`, source: 'forkSecrets' }
    if (isPlugin && (moment === 'pushed' || moment === 'comment'))
      return { text: 'Perhaps. The run starts. But Anthropic’s review plugin is told to stop when Claude has already commented, and the rest of this file tells it to go on.', source: 'reviewPlugin', isGap: true }
    return { text: `Perhaps. ${MAYBE}`, source: 'pullRequestEvent' }
  }
  if (outcome === 'waits')
    return { text: `Not on its own. The workflow starts, but it has no prompt. Claude waits for ${phrase} in the title or description.`, source: 'trigger', isGap: moment === 'opened' }

  switch (moment) {
    case 'opened':
      return outcome === 'runs'
        ? { text: `Yes. Claude runs.${onlyWhen(workflow, reached!.event.event)}`, source: 'modes' }
        : { text: waitsForLabel(workflow) ? 'No. It waits until someone adds a label.' : 'No. This workflow does not start then.', source: 'pullRequestEvent', isGap: !waitsForLabel(workflow) && outcomes.comment === 'no' && outcomes.ready === 'no' }
    case 'pushed':
      if (outcome === 'runs')
        return { text: 'Yes. Claude runs again on every push.', source: 'pullRequestEvent' }
      if (isSecurityReview)
        return { text: 'No. The security review runs once for each pull request. Set `run-every-commit: true` to change that.', source: 'securityReview', isGap: true }
      if (outcome === 'stops')
        return { text: 'The run starts, then stops. Anthropic’s review plugin is told to stop when Claude has already commented. You get one review for each pull request.', source: 'reviewPlugin', isGap: true }
      return { text: 'No. A push does not start this workflow. You get one review for each pull request.', source: 'pullRequestEvent', isGap: outcomes.opened !== 'no' }
    case 'draft':
      if (outcome === 'runs')
        return { text: 'Yes. Drafts get a run too.', source: 'pullRequestEvent' }
      if (outcome === 'stops')
        return { text: 'The run starts, then stops. The plugin skips drafts.', source: 'reviewPlugin' }
      return { text: 'No. Drafts are skipped.', source: 'pullRequestEvent' }
    case 'ready':
      if (outcome === 'runs')
        return { text: 'Yes. Claude runs then.', source: 'pullRequestEvent' }
      if (outcomes.draft === 'runs' || outcomes.draft === 'maybe')
        return { text: 'No new run. Drafts do not wait, so Claude already had its turn.', source: 'pullRequestEvent' }
      return outcomes.opened === 'no'
        ? { text: 'No. This workflow does not start then.', source: 'pullRequestEvent' }
        : { text: 'No. Drafts are skipped, and nothing starts when they become ready. Claude never runs, unless someone pushes again.', source: 'pullRequestEvent', isGap: true }
    case 'fork':
      if (outcome === 'runs')
        return { text: 'Yes. A stranger can start a run that has your secrets.', source: 'forks', isGap: true }
      if (outcome === 'stops' && isTarget)
        return { text: 'No review. This file lets outsiders in, but the newest action skips forks unless you set `allow_fork_prs: true`. Read its warning first.', source: 'forks', isGap: true }
      if (outcome === 'stops')
        return { text: 'No review. The newest action skips forks. The check can still turn green.', source: 'forks' }
      if (outcome === 'fails' && isTarget)
        return { text: 'The run fails. The action refuses people without write access.', source: 'whoCanTrigger' }
      if (outcome === 'fails')
        return { text: 'No review. GitHub gives a run from a public fork no secrets, so Claude cannot log in.', source: 'forkSecrets' }
      return { text: 'No. Forks are skipped.', source: 'forks' }
    case 'bot':
      if (outcome === 'runs')
        return { text: 'Yes. Claude runs.', source: 'whoCanTrigger' }
      if (outcome === 'fails' && reached?.claude.kind === 'action')
        return { text: 'The run fails with a red cross. The action refuses bots that `allowed_bots` does not name.', source: 'whoCanTrigger', isGap: true }
      if (outcome === 'fails')
        return { text: 'The run fails. A Dependabot run gets no Actions secrets, so Claude cannot log in.', source: 'forkSecrets', isGap: true }
      return { text: 'No. Bots are skipped.', source: 'whoCanTrigger' }
    case 'comment':
      if (outcome === 'runs')
        return { text: `Yes, with the comment “${reached!.event.comment}”.`, source: 'modes' }
      if (outcome === 'stops')
        return { text: 'The run starts, then stops. The plugin is told to stop when Claude has already commented.', source: 'reviewPlugin', isGap: true }
      return { text: 'No. Comments do not start this workflow.', source: 'issueComment' }
  }
}

export function answerMoments(workflow: Workflow, steps: ClaudeStep[]): MomentAnswer[] {
  const reached = Object.fromEntries(MOMENTS.map(({ id }) => [id, reachedAt(workflow, steps, id)])) as Record<MomentId, Reached | undefined>
  const outcomes = Object.fromEntries(MOMENTS.map(({ id }) => [id, reached[id]?.outcome ?? 'no'])) as Record<MomentId, Outcome>
  const hasReview = steps.some(claude => isReview(workflow, claude))
  return MOMENTS.map((moment) => {
    const { text, source, isGap = false } = write(workflow, moment.id, reached[moment.id], outcomes)
    return { ...moment, outcome: outcomes[moment.id], text, source, isGap: isGap && (hasReview || moment.id === 'fork') }
  })
}

/** Whether a push leads to a check of the problems that Claude found before. */
export function answerFollowUp(workflow: Workflow, steps: ClaudeStep[], moments: MomentAnswer[]): { text: string, source: SourceId, isGap: boolean } | undefined {
  const pushed = moments.find(({ id }) => id === 'pushed')!
  if (!steps.some(claude => isReview(workflow, claude)) || moments.every(({ id, outcome }) => id === 'comment' || outcome === 'no' || outcome === 'waits'))
    return undefined
  const comment = moments.find(({ id }) => id === 'comment')!
  if (pushed.outcome === 'no' && (comment.outcome === 'runs' || comment.outcome === 'maybe'))
    return { text: 'Not on its own. A push starts nothing, but someone can ask again in a comment.', source: pushed.source, isGap: false }
  if (reachedAt(workflow, steps, 'pushed')?.claude.kind === 'action' && pushed.outcome === 'stops')
    return { text: 'No. Nothing looks at the fix after a push. To get that, replace the plugin with a prompt of your own.', source: 'reviewPlugin', isGap: true }
  if (pushed.outcome === 'no' || pushed.outcome === 'stops')
    return { text: 'No. Nothing looks at the fix after a push. Someone has to check it by hand.', source: pushed.source, isGap: true }
  const claude = reachedAt(workflow, steps, 'pushed')!.claude
  const prompt = promptOf(claude)
  // A short prompt around an expression says little. The real words are in another step or file.
  if (claude.kind !== 'action' || (reviewCommand(prompt) === 'none' && prompt.replace(/\$\{\{[\s\S]*?\}\}/g, '').trim().length < 80))
    return { text: 'We cannot tell. The instructions for Claude are not all in this file.', source: 'modes', isGap: false }
  if (isRepeatAware(prompt))
    return { text: 'Perhaps. The prompt talks about earlier comments. Test it: fix one finding, push, and see what Claude says about it.', source: 'modes', isGap: false }
  if (reviewCommand(prompt) === 'built-in')
    return { text: 'Not that we can find. Claude reviews the pull request again. The docs for this command do not say that it checks earlier comments.', source: 'builtInReview', isGap: true }
  return { text: 'Not by itself. Claude runs again, but the prompt does not ask about its earlier comments. The same finding can come back. To ask, add a line such as “First, say which of your earlier comments are fixed.”', source: 'reviewWorkflow', isGap: true }
}
