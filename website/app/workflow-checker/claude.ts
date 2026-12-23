import type { EventCase, MomentId } from './events.ts'
import type { Truth } from './expression.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { COMMENT_EVENTS, eventsFor, PULL_REQUEST_EVENTS } from './events.ts'
import { fillIn, plainText, readable, textOf, truth, UNKNOWN } from './expression.ts'
import { needsIdToken } from './permissions.ts'
import { environmentOf, stepsOf } from './workflow.ts'

/**
 * What happens inside a Claude step, once GitHub has started it.
 *
 * - `runs`: Claude does the work.
 * - `stops`: Claude is told to stop, or the action skips the run.
 * - `fails`: the run ends with an error.
 * - `waits`: Claude does nothing without a mention.
 * - `maybe`: the file does not say enough.
 * - `no`: nothing starts.
 */
export type Outcome = 'runs' | 'maybe' | 'fails' | 'stops' | 'waits' | 'no'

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

export function tracksProgress(claude: ClaudeStep): boolean {
  return isTrue(claude.inputs.track_progress) || (claude.inputs.track_progress?.includes('${{') === true && truth(fillIn(claude.inputs.track_progress, eventsFor('opened')[0]!.scopes[0]!)) === 'yes')
}

/** Whether a setting is `true` in one event. An expression can depend on something that the file does not show. */
function settingOf(value: string | undefined, event: EventCase): Truth {
  if (!value?.includes('${{'))
    return isTrue(value) ? 'yes' : 'no'
  const texts = new Set(event.scopes.map(scope => textOf(readable(() => fillIn(value, scope), UNKNOWN))))
  if (texts.size > 1 || texts.has(undefined))
    return 'maybe'
  return isTrue([...texts][0]) ? 'yes' : 'no'
}

/** Bots that the action accepts. Claude's own account is on some lists, but it does not open pull requests by itself. */
export function allowedBots(claude: ClaudeStep): string[] {
  return (claude.inputs.allowed_bots ?? '').split(',').map(name => name.trim()).filter(name => name && !name.includes('${{') && !/^(?:claude|github-actions)(?:\[bot\])?$/i.test(name))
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

/** Whether the step has an API key, a plan token or a cloud login. An earlier step can also set one. */
export function hasLogin(workflow: Workflow, claude: ClaudeStep): Truth {
  const { inputs } = claude
  const env = environmentOf(workflow, claude)
  const names = ['anthropic_api_key', 'claude_code_oauth_token', 'claude-api-key', 'anthropic_federation_rule_id', 'use_bedrock', 'use_vertex', 'use_foundry']
  const variables = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
  if (names.some(name => inputs[name]?.trim()) || variables.some(name => env[name]?.trim()))
    return 'yes'
  const isQuiet = stepsOf(claude.job).slice(0, claude.index).every(({ uses, run }) => typeof uses === 'string' ? /^actions\//.test(uses) : !String(run).includes('GITHUB_ENV'))
  return isQuiet && claude.kind !== 'cli' ? 'no' : 'maybe'
}

/** Why a run ends with an error before Claude reads a line. */
export type Fault = 'github login' | 'claude login' | 'event'

export function faultOf(workflow: Workflow, claude: ClaudeStep, event: string): Fault | undefined {
  if (claude.kind === 'action' && ![...PULL_REQUEST_EVENTS, ...COMMENT_EVENTS, 'issues'].includes(event))
    return 'event'
  if (needsIdToken(workflow, claude))
    return 'github login'
  return hasLogin(workflow, claude) === 'no' ? 'claude login' : undefined
}

export interface StepOutcome {
  outcome: Outcome
  fault?: Fault
  /** Paths of values that the file does not show. */
  doubt?: string
}

/** Outsiders who may start the action: nobody, somebody or everybody. */
function letsOutsidersIn(claude: ClaudeStep): Truth {
  const allowed = claude.inputs.allowed_non_write_users?.trim()
  if (!allowed || !claude.inputs.github_token?.trim())
    return 'no'
  return /\*|user\.login|github\.actor/.test(allowed) ? 'yes' : 'maybe'
}

function mentions(comment: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|\\s)${escaped}(?:[\\s.,!?;:]|$)`, 'i').test(comment)
}

/** What Claude's own action does. */
function actionOutcome(workflow: Workflow, claude: ClaudeStep, moment: MomentId, event: EventCase, isForkComment: boolean): StepOutcome {
  const { inputs } = claude
  const isPullRequest = PULL_REQUEST_EVENTS.includes(event.event)
  const allowsForks = claude.version === 'beta' ? 'yes' : settingOf(inputs.allow_fork_prs, event)

  if (moment === 'fork' && isPullRequest) {
    // A fork's pull_request run gets no secrets, and an outsider has no write access.
    if (event.event === 'pull_request')
      return { outcome: allowsForks === 'no' ? 'stops' : 'fails' }
    const answer = letsOutsidersIn(claude)
    if (answer === 'no')
      return { outcome: 'fails' }
    if (allowsForks === 'no')
      return { outcome: 'stops' }
    if (answer === 'maybe' || allowsForks === 'maybe')
      return { outcome: 'maybe', doubt: answer === 'maybe' ? 'github.actor' : 'allow_fork_prs' }
  }
  if (isForkComment && allowsForks === 'no')
    return { outcome: 'stops' }

  const fault = faultOf(workflow, claude, event.event)
  if (fault)
    return { outcome: 'fails', fault }
  if (event.bot) {
    const allowed = allowedBots(claude).map(name => name.toLowerCase().replace(/\[bot\]$/, ''))
    if (!allowed.includes('*') && !allowed.includes(event.bot.replace(/\[bot\]$/, '')))
      return inputs.allowed_bots?.includes('${{') ? { outcome: 'maybe', doubt: 'allowed_bots' } : { outcome: 'fails' }
    if (event.bot === 'dependabot[bot]')
      return { outcome: 'maybe', doubt: 'dependabot secrets' }
  }

  const prompt = promptOf(claude)
  const hasPrompt = prompt.trim() ? truth(fillIn(prompt, event.scopes[0]!)) : 'no'
  if (hasPrompt === 'maybe')
    return { outcome: 'maybe', doubt: 'prompt' }
  if (hasPrompt === 'no')
    return { outcome: event.comment !== undefined && mentions(event.comment, inputs.trigger_phrase || '@claude') ? 'runs' : 'waits' }
  if (reviewCommand(prompt) === 'plugin') {
    if (moment === 'draft')
      return { outcome: 'stops' }
    if (moment === 'pushed' || moment === 'comment')
      return isRepeatAware(prompt) || tracksProgress(claude) ? { outcome: 'maybe', doubt: 'plugin' } : { outcome: 'stops' }
  }
  return { outcome: 'runs' }
}

export function outcomeOf(workflow: Workflow, claude: ClaudeStep, moment: MomentId, event: EventCase, isForkComment = false): StepOutcome {
  if (claude.kind === 'action')
    return actionOutcome(workflow, claude, moment, event, isForkComment)
  // Without Claude's own action there is no check of the person, only GitHub's rule about secrets.
  if (event.event === 'pull_request' && (moment === 'fork' || event.bot === 'dependabot[bot]'))
    return { outcome: 'fails' }
  const fault = faultOf(workflow, claude, event.event)
  if (fault)
    return { outcome: 'fails', fault }
  if (claude.kind === 'security-review' && moment === 'pushed' && event.event === 'pull_request' && !isTrue(claude.inputs['run-every-commit']))
    return { outcome: 'stops' }
  return { outcome: 'runs' }
}

/** A prompt that is mostly an expression says little. The real words are in another step or file. */
export function hasHiddenPrompt(claude: ClaudeStep): boolean {
  const prompt = promptOf(claude)
  return claude.kind !== 'action' || (reviewCommand(prompt) === 'none' && plainText(prompt).length < 80)
}
