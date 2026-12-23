import type { Fault, Outcome } from './claude.ts'
import type { EventCase, Moment, MomentId } from './events.ts'
import type { Scope, Truth } from './expression.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { allowedBots, hasHiddenPrompt, isRepeatAware, isReview, outcomeOf, promptOf, reviewCommand } from './claude.ts'
import { explain, joinWords } from './doubts.ts'
import { anyEvent, BOTS, COMMENT_EVENTS, commentEvents, eventsFor, inRepository, MOMENTS, PULL_REQUEST_EVENTS } from './events.ts'
import { readable, repositoriesIn, UNKNOWN } from './expression.ts'
import { listOf, readPullRequestFilter, readPushFilter } from './filters.ts'
import { commentsFor, conditionsOf, needsOf, readStep } from './workflow.ts'

export interface MomentAnswer extends Moment {
  outcome: Outcome
  text: string
  source: SourceId
  /** The answer is one that most people would want to change. */
  isGap: boolean
}

const STRONGEST: Outcome[] = ['runs', 'maybe', 'fails', 'stops', 'waits', 'no']
const DEFAULT_TYPES = ['opened', 'synchronize', 'reopened']

/** The activity types that start a workflow for one event. */
export function typesOf(event: string, filter: Mapping): string[] | undefined {
  return listOf(filter.types) ?? (PULL_REQUEST_EVENTS.includes(event) ? DEFAULT_TYPES : undefined)
}

export interface Reached {
  outcome: Outcome
  /** Whether GitHub starts the step. */
  starts: Truth
  claude: ClaudeStep
  event: EventCase
  fault?: Fault
  doubts: string[]
  /** Sentences from the filters, such as "Only for pull requests into `main`." */
  limits: string[]
}

/** An environment can hold a run until a person approves it. */
function environmentsOf(workflow: Workflow, claude: ClaudeStep): string[] {
  const jobs = [claude.jobId, ...needsOf(claude.job)].map(id => workflow.jobs[id]?.environment)
  return jobs.flatMap((environment) => {
    const name = typeof environment === 'object' && environment !== null ? (environment as Mapping).name : environment
    return name ? [`environment ${name}`] : []
  })
}

function reachEvent(workflow: Workflow, claude: ClaudeStep, moment: MomentId, event: EventCase, isForkComment: boolean): Reached[] {
  const filter = workflow.events[event.event]
  if (!filter)
    return []
  const types = typesOf(event.event, filter)
  const isEditOnly = Boolean(event.action && types && !types.includes(event.action) && types.includes('edited') && COMMENT_EVENTS.includes(event.event))
  if (event.action && types && !types.includes(event.action) && !isEditOnly)
    return []
  const { answer, limits } = event.event === 'push' ? readPushFilter(filter) : PULL_REQUEST_EVENTS.includes(event.event) ? readPullRequestFilter(filter) : { answer: 'yes', limits: [] }
  if (answer === 'no')
    return []
  const step = readStep(workflow, claude, event.scopes)
  if (step.starts === 'no')
    return []
  const inside = outcomeOf(workflow, claude, moment, event, isForkComment)
  const outer = [...step.doubts, ...isEditOnly ? ['comment.edited'] : [], ...environmentsOf(workflow, claude)]
  const isUncertain = answer === 'maybe' || outer.length > 0
  return [{
    outcome: isUncertain && inside.outcome === 'runs' ? 'maybe' : inside.outcome,
    starts: isUncertain ? 'maybe' : 'yes',
    claude,
    event,
    ...inside.fault && { fault: inside.fault },
    doubts: [...outer, ...inside.doubt ? [inside.doubt] : []],
    limits,
  }]
}

function strongest(reached: Reached[]): Reached | undefined {
  return reached.sort((a, b) => STRONGEST.indexOf(a.outcome) - STRONGEST.indexOf(b.outcome))[0]
}

/** Tries the words that the file waits for. When none of them works, the words are unknown and not absent. */
function reachComment(workflow: Workflow, claude: ClaudeStep, isFork = false): Reached | undefined {
  if (!COMMENT_EVENTS.some(event => workflow.events[event]))
    return undefined
  const reach = (events: EventCase[]) => events.flatMap(event => reachEvent(workflow, claude, 'comment', event, isFork))
  const known = strongest(commentsFor(workflow, claude).flatMap(comment => reach(commentEvents(comment, isFork))))
  return known && known.outcome !== 'waits' ? known : strongest([...known ? [known] : [], ...reach(commentEvents(UNKNOWN, isFork))])
}

/** The strongest thing that any Claude step does at one moment. */
export function reachedAt(workflow: Workflow, steps: ClaudeStep[], moment: MomentId): Reached | undefined {
  return strongest(steps.flatMap((claude) => {
    if (moment === 'comment')
      return reachComment(workflow, claude) ?? []
    return eventsFor(moment).flatMap(event => reachEvent(workflow, claude, moment, event, false))
  }))
}

/** Whether an event can start Claude at all, for any person, draft or label. */
export function canStart(workflow: Workflow, claude: ClaudeStep, event: string, action?: string): boolean {
  if (!PULL_REQUEST_EVENTS.includes(event)) {
    // A called file sees the event of the file that calls it.
    const scope: Scope = event === 'workflow_call' ? {} : { github: { event_name: event } }
    return readStep(workflow, claude, [scope]).starts !== 'no'
  }
  return readPullRequestFilter(workflow.events[event]!).answer !== 'no' && anyEvent(event, action).some(scope => readStep(workflow, claude, [scope]).starts !== 'no')
}

const NOT_THEN: Written = { text: 'No. This workflow does not start then.', source: 'pullRequestEvent' }
const WAITS_FOR_LABEL: Written = { text: 'No. It waits until someone adds a label.', source: 'pullRequestEvent' }

interface Written { text: string, source: SourceId, isGap?: boolean }

const FAULTS: Record<Fault, { reason: string, source: SourceId }> = {
  'github login': { reason: 'Claude cannot log in to GitHub, because the job has no `id-token: write`.', source: 'githubToken' },
  'claude login': { reason: 'We found no login for Claude.', source: 'loginCheck' },
  'event': { reason: 'Claude’s action does not accept the `push` event.', source: 'eventNames' },
}

function writeFault(fault: Fault, starts: Truth): Written {
  const { reason, source } = FAULTS[fault]
  return { text: `${starts === 'yes' ? 'The run starts, then fails.' : 'When a run starts, it fails.'} ${reason}`, source, isGap: true }
}

function thenStops({ starts }: Reached): string {
  return starts === 'yes' ? 'The run starts, then stops.' : 'When a run starts, it stops.'
}

function waitsForLabel({ events }: Workflow): boolean {
  return PULL_REQUEST_EVENTS.some(event => events[event] && typesOf(event, events[event])?.includes('labeled'))
}

/** Everything that makes Claude run less often than the answer sounds. */
function limitsOf(workflow: Workflow, { claude, event, limits }: Reached): string {
  const names = conditionsOf(workflow, claude).map(condition => readable(() => repositoriesIn(condition.replace(/^\s*\$\{\{|\}\}\s*$/g, '')), { only: [], except: [] }))
  // A name without a slash is an owner.
  const list = (repositories: string[]) => joinWords([...new Set(repositories)].map(name => name.includes('/') ? `the repository \`${name}\`` : `repositories of \`${name}\``), 'or')
  // A name matters only when another repository gives another answer.
  const isStarted = (isNamed: boolean) => readStep(workflow, claude, inRepository(event.scopes, isNamed)).starts === 'yes'
  const only = names.some(name => name.only.length > 0) && !isStarted(false) && list(names.flatMap(name => name.only))
  const except = names.some(name => name.except.length > 0) && !isStarted(true) && list(names.flatMap(name => name.except))
  const needs = needsOf(claude.job).map(id => `\`${id}\``)
  return [
    ...limits,
    only && `Only in ${only}.`,
    except && `Not in ${except}.`,
    needs.length > 0 && `Only after the ${needs.length === 1 ? 'job' : 'jobs'} ${joinWords(needs)}.`,
  ].filter(Boolean).map(sentence => ` ${sentence}`).join('')
}

function writePerhaps(moment: MomentId, reached: Reached): Written {
  if (reached.doubts.includes('plugin'))
    return { text: 'Perhaps. Anthropic’s review plugin is told to stop when Claude has already commented, but the rest of this file tells it to go on.', source: 'reviewPlugin', isGap: true }
  const reasons = [reached.doubts.length > 0 && explain(reached.doubts), ...reached.limits].filter(Boolean).join(' ')
  const isApproval = reached.doubts.length > 0 && reached.doubts.every(doubt => doubt.startsWith('environment '))
  return { text: `Perhaps. ${reasons}`, source: isApproval ? 'environments' : moment === 'comment' ? 'issueComment' : 'pullRequestEvent' }
}

type Outcomes = Record<MomentId, Outcome>

function write(workflow: Workflow, moment: Exclude<MomentId, 'draft' | 'fork' | 'bot'>, reached: Reached | undefined, outcomes: Outcomes): Written {
  const phrase = reached?.claude.inputs.trigger_phrase || '@claude'
  if (reached?.outcome === 'maybe')
    return writePerhaps(moment, reached)
  if (reached?.fault)
    return writeFault(reached.fault, reached.starts)
  if (reached?.outcome === 'waits') {
    return moment === 'comment'
      ? { text: `Claude answers only to a comment with \`${phrase}\`.`, source: 'trigger', isGap: true }
      : { text: `Not on its own. The file has no prompt, so Claude waits for \`${phrase}\` in the title or description.`, source: 'trigger', isGap: moment === 'opened' }
  }
  const isRunning = reached?.outcome === 'runs'
  switch (moment) {
    case 'opened':
      if (isRunning)
        return { text: `Yes. Claude runs.${limitsOf(workflow, reached)}`, source: 'modes' }
      if (waitsForLabel(workflow))
        return WAITS_FOR_LABEL
      if (outcomes.comment !== 'no')
        return { text: 'No. Claude waits for a comment.', source: 'issueComment' }
      return { ...NOT_THEN, isGap: outcomes.ready === 'no' && outcomes.pushed === 'no' }
    case 'pushed':
      if (isRunning)
        return { text: `Yes. Claude runs again${reached.limits.length > 0 ? '' : ' on every push'}.${reached.limits.map(limit => ` ${limit}`).join('')}`, source: 'pullRequestEvent' }
      if (reached?.claude.kind === 'security-review')
        return { text: 'No. The security review runs once for each pull request. Set `run-every-commit: true` to change that.', source: 'securityReview', isGap: true }
      if (reached?.outcome === 'stops')
        return { text: `${thenStops(reached)} Anthropic’s review plugin is told to stop when Claude has already commented. You get one review for each pull request.`, source: 'reviewPlugin', isGap: true }
      return { text: 'No. A push does not start Claude.', source: 'pullRequestEvent', isGap: outcomes.opened !== 'no' }
    case 'ready':
      if (isRunning)
        return { text: `Yes. Claude runs then${outcomes.draft === 'runs' ? ', also when it has already looked at the draft' : ''}.${outcomes.opened === 'no' ? limitsOf(workflow, reached) : ''}`, source: 'pullRequestEvent' }
      if (outcomes.opened === 'no' && outcomes.pushed === 'no')
        return NOT_THEN
      if (outcomes.opened === 'no' && waitsForLabel(workflow))
        return WAITS_FOR_LABEL
      if (outcomes.draft === 'no' || outcomes.draft === 'stops')
        return { text: `No. Claude leaves drafts alone, and nothing starts when they become ready. ${outcomes.pushed === 'no' ? 'So a pull request that opens as a draft never gets a run.' : 'Only the next push does.'}`, source: 'pullRequestEvent', isGap: true }
      return { text: 'No new run. This file does not wait for a draft to be ready.', source: 'pullRequestEvent' }
    case 'comment':
      if (isRunning) {
        const { event, comment } = reached.event
        const place = event === 'issue_comment' ? 'the comment' : event === 'pull_request_review' ? 'a review that says' : 'a comment on a line that says'
        return { text: comment === undefined ? 'Yes, with any comment.' : `Yes, with ${place} “${comment}”.`, source: 'modes' }
      }
      if (reached?.outcome === 'stops')
        return { text: `${thenStops(reached)} The plugin is told to stop when Claude has already commented.`, source: 'reviewPlugin', isGap: true }
      return { text: 'No. Comments do not start Claude.', source: 'issueComment' }
  }
}

/** Nothing that happens to a pull request by itself starts Claude. */
function isIdle({ opened, pushed, ready }: Outcomes): boolean {
  return [opened, pushed, ready].every(outcome => outcome === 'no')
}

/** A draft can start Claude when it opens, on a push, or both. */
function writeDraft(workflow: Workflow, steps: ClaudeStep[], reached: Reached | undefined, outcomes: Outcomes): Written {
  if (!reached && outcomes.opened === 'no' && outcomes.pushed === 'no')
    return outcomes.ready === 'no' ? NOT_THEN : { text: 'No. Claude waits until the draft is ready.', source: 'pullRequestEvent' }
  if (!reached)
    return { text: 'No. Drafts are skipped.', source: 'pullRequestEvent' }
  if (reached.fault)
    return writeFault(reached.fault, reached.starts)
  if (reached.outcome === 'stops')
    return { text: `${thenStops(reached)} The plugin skips drafts.`, source: 'reviewPlugin' }
  if (reached.outcome === 'waits')
    return { text: 'The same. Claude waits for a mention.', source: 'trigger' }
  if (reached.outcome === 'maybe')
    return writePerhaps('draft', reached)
  const actions = new Set(steps.flatMap(claude => eventsFor('draft').flatMap(event => reachEvent(workflow, claude, 'draft', event, false).filter(({ outcome }) => outcome === 'runs').map(() => event.action ?? 'synchronize'))))
  if (actions.has('opened'))
    return { text: actions.has('synchronize') ? 'Yes. Drafts get a run too, also on every push.' : 'Yes. A draft gets a run when it opens.', source: 'pullRequestEvent' }
  return { text: 'Yes, on a push to the draft. Opening it starts nothing.', source: 'pullRequestEvent' }
}

function writeFork(reached: Reached | undefined, comment: Reached | undefined, outcomes: Outcomes): Written {
  if (reached?.outcome === 'runs')
    return { text: 'Yes. A stranger can start a run that has your secrets.', source: 'forks', isGap: true }
  if (reached?.outcome === 'maybe')
    return { ...writePerhaps('fork', reached), source: 'forks' }
  if (comment?.outcome === 'runs' || comment?.outcome === 'maybe')
    return { text: 'Not by itself. When someone with write access asks in a comment, Claude can look at it.', source: 'forks' }
  const isTarget = reached?.event.event === 'pull_request_target'
  if (reached?.outcome === 'stops' && isTarget)
    return { text: 'No review. This file lets outsiders in, but the newest action skips forks unless you set `allow_fork_prs: true`. Read its warning first.', source: 'forks', isGap: true }
  if (reached?.outcome === 'stops')
    return { text: 'No review. The newest action skips forks. The check can still turn green.', source: 'forks' }
  if (reached?.fault)
    return writeFault(reached.fault, reached.starts)
  if (reached?.outcome === 'fails')
    return isTarget ? { text: `${reached.starts === 'yes' ? 'The run fails.' : 'When a run starts, it fails.'} The action refuses people without write access.`, source: 'whoCanTrigger' } : { text: 'No review. GitHub gives a run from a public fork no secrets, so Claude cannot log in.', source: 'forkSecrets' }
  if (outcomes.comment === 'runs' || outcomes.comment === 'maybe')
    return { text: 'No. The newest action skips forks, also when someone asks in a comment.', source: 'forks' }
  return isIdle(outcomes) ? NOT_THEN : { text: 'No. Forks are skipped.', source: 'forks' }
}

const BOT_NAMES: Record<string, string> = { 'dependabot[bot]': 'Dependabot', 'renovate[bot]': 'Renovate', 'another-app[bot]': 'other bots' }

function answerBots(workflow: Workflow, steps: ClaudeStep[], outcomes: Outcomes): Written & { outcome: Outcome } {
  const named = steps.flatMap(allowedBots).filter(name => name !== '*').map(name => `${name.replace(/\[bot\]$/, '')}[bot]`)
  const bots = [...new Set([...BOTS.slice(0, 2), ...named, BOTS[2]!])]
  const answers = bots.map((bot): [string, Reached | undefined] => [bot, strongest(steps.flatMap(claude => eventsFor('bot', bots).filter(event => event.bot === bot).flatMap(event => reachEvent(workflow, claude, 'bot', event, false))))])
  const outcome = strongest(answers.flatMap(([, reached]) => reached ?? []))?.outcome ?? 'no'
  const faulty = answers.find(([, reached]) => reached?.fault)?.[1]
  if (faulty?.fault)
    return { ...writeFault(faulty.fault, faulty.starts), outcome }
  const which = (wanted: (reached: Reached | undefined) => boolean) => answers.filter(([, reached]) => wanted(reached)).map(([bot]) => BOT_NAMES[bot] ?? `\`${bot}\``)
  const skipped = which(reached => !reached)
  const failing = which(reached => reached?.outcome === 'fails')
  const running = which(reached => reached?.outcome === 'runs' || reached?.outcome === 'stops' || reached?.outcome === 'waits')
  const unsure = answers.filter(([, reached]) => reached?.outcome === 'maybe')
  if (skipped.length === answers.length)
    return { ...isIdle(outcomes) ? NOT_THEN : { text: 'No. Bots are skipped.', source: 'whoCanTrigger' }, outcome }
  const isAction = steps.some(({ kind }) => kind === 'action')
  const isFailureSure = answers.every(([, reached]) => reached?.outcome !== 'fails' || reached.starts === 'yes')
  const failure = isFailureSure ? 'the run fails' : 'a run fails if it starts'
  const whole = (names: string[]) => names.length === answers.length
  const start = (text: string) => text[0]!.toUpperCase() + text.slice(1)
  const parts = [
    running.length > 0 && (whole(running) ? 'Yes. Claude runs.' : `Yes for ${joinWords(running)}.`),
    ...unsure.length > 0 ? [unsure.length === answers.length && unsure.every(([, reached]) => !reached!.doubts.includes('dependabot secrets')) ? `Perhaps. ${explain(unsure[0]![1]!.doubts)}` : `Perhaps for ${joinWords(unsure.map(([bot]) => BOT_NAMES[bot] ?? `\`${bot}\``))}.`] : [],
    unsure.some(([, reached]) => reached!.doubts.includes('dependabot secrets')) && 'For Dependabot, save the login as a Dependabot secret too.',
    skipped.length > 0 && `${start(joinWords(skipped))} ${skipped.length === 1 && skipped[0] !== 'other bots' ? 'is' : 'are'} skipped.`,
    failing.length > 0 && (isAction
      ? `${whole(failing) ? `${isFailureSure ? 'The run fails' : 'When a run starts, it fails'} with a red cross.` : `For ${joinWords(failing)}, ${failure}.`} The action refuses bots that \`allowed_bots\` does not name.`
      : `For ${joinWords(failing)}, ${failure}. ${failing.includes('Dependabot') ? 'It gets no Actions secrets, so Claude cannot log in.' : ''}`),
  ].filter(Boolean)
  return { text: parts.join(' ').trim(), source: isAction ? 'whoCanTrigger' : 'forkSecrets', isGap: failing.length > 0, outcome }
}

export function answerMoments(workflow: Workflow, steps: ClaudeStep[]): MomentAnswer[] {
  const reached = Object.fromEntries(MOMENTS.map(({ id }) => [id, reachedAt(workflow, steps, id)])) as Record<MomentId, Reached | undefined>
  const outcomes = Object.fromEntries(MOMENTS.map(({ id }) => [id, reached[id]?.outcome ?? 'no'])) as Outcomes
  const forkComment = strongest(steps.flatMap(claude => reachComment(workflow, claude, true) ?? []))
  const hasReview = steps.some(claude => isReview(workflow, claude))
  // Without a pull request event, questions about drafts and bots have no answer.
  const listensToPullRequests = PULL_REQUEST_EVENTS.some(event => workflow.events[event])
  return MOMENTS.filter(({ id }) => listensToPullRequests || !['draft', 'ready', 'bot'].includes(id)).map((moment) => {
    const { id } = moment
    const bots = id === 'bot' ? answerBots(workflow, steps, outcomes) : undefined
    const written = bots ?? (id === 'draft' ? writeDraft(workflow, steps, reached.draft, outcomes) : id === 'fork' ? writeFork(reached.fork, forkComment, outcomes) : write(workflow, id as 'opened', reached[id], outcomes))
    return { ...moment, outcome: bots?.outcome ?? outcomes[id], text: written.text, source: written.source, isGap: Boolean(written.isGap) && (hasReview || id === 'fork') }
  })
}

/** Whether a push leads to a check of the problems that Claude found before. */
export function answerFollowUp(workflow: Workflow, steps: ClaudeStep[], moments: MomentAnswer[]): { text: string, source: SourceId, isGap: boolean } | undefined {
  const outcomeAt = (id: MomentId) => moments.find(moment => moment.id === id)?.outcome ?? 'no'
  const isStarted = (outcome: Outcome) => outcome === 'runs' || outcome === 'maybe'
  const pushed = reachedAt(workflow, steps, 'pushed')
  if (!steps.some(claude => isReview(workflow, claude)) || !(['opened', 'pushed', 'ready'] as const).some(id => isStarted(outcomeAt(id))))
    return undefined
  if (outcomeAt('pushed') === 'no' && isStarted(outcomeAt('comment')))
    return { text: 'Not on its own. A push starts nothing, but someone can ask again in a comment.', source: 'pullRequestEvent', isGap: false }
  if (!pushed || !isStarted(pushed.outcome)) {
    return pushed?.outcome === 'stops' && pushed.claude.kind === 'action'
      ? { text: 'No. Nothing looks at the fix after a push. To get that, replace the plugin with a prompt of your own.', source: 'reviewPlugin', isGap: true }
      : { text: 'No. Nothing looks at the fix after a push. Someone has to check it by hand.', source: 'pullRequestEvent', isGap: true }
  }
  if (hasHiddenPrompt(pushed.claude))
    return { text: 'We cannot tell. The instructions for Claude are not all in this file.', source: 'modes', isGap: false }
  const prompt = promptOf(pushed.claude)
  if (isRepeatAware(prompt))
    return { text: 'Perhaps. The prompt talks about earlier comments. Test it: fix one finding, push, and see what Claude says about it.', source: 'modes', isGap: false }
  if (reviewCommand(prompt) === 'built-in')
    return { text: 'Not that we can find. Claude reviews the pull request again. The docs for this command do not say that it checks earlier comments.', source: 'builtInReview', isGap: true }
  return { text: 'Not by itself. Claude runs again, but the prompt does not ask about its earlier comments. The same finding can come back. To ask, add a line such as “First, say which of your earlier comments are fixed.”', source: 'reviewWorkflow', isGap: true }
}
