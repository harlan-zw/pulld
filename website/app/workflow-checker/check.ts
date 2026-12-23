import type { MomentId } from './events.ts'
import type { MomentAnswer } from './moments.ts'
import type { SetupAnswer } from './setup.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { faultOf } from './claude.ts'
import { PULL_REQUEST_EVENTS } from './events.ts'
import { readPullRequestFilter } from './filters.ts'
import { answerFollowUp, answerMoments, canStart, reachedAt, typesOf } from './moments.ts'
import { REPAIRS } from './repair.ts'
import { answerSetup } from './setup.ts'
import { calledFiles, findClaudeSteps, parseWorkflow } from './workflow.ts'

export interface Correction {
  text: string
  changes: string[]
}

export type Report
  = | { status: 'empty' | 'commented-out' | 'not-a-workflow' | 'no-claude' }
    | { status: 'invalid', message: string, line: number | undefined }
    | { status: 'elsewhere', file: string }
    | {
      status: 'checked'
      moments: MomentAnswer[] | undefined
      /** The most important answer, in one or two short sentences. */
      summary: string
      followUp: { text: string, source: SourceId, isGap: boolean } | undefined
      setup: SetupAnswer[]
      correction: Correction | undefined
    }

const MOMENT_IDS: MomentId[] = ['opened', 'pushed', 'draft', 'ready', 'fork', 'bot', 'comment']

interface Reading {
  steps: ClaudeStep[]
  moments: MomentAnswer[]
}

/** Claude steps that a pull request can reach. When there are none, all of them. */
function read(workflow: Workflow): Reading & { isReached: boolean } {
  const all = findClaudeSteps(workflow)
  const reached = all.filter(claude => MOMENT_IDS.some(id => reachedAt(workflow, [claude], id)))
  const steps = reached.length > 0 ? reached : all
  return { steps, moments: answerMoments(workflow, steps), isReached: reached.length > 0 }
}

const STARTERS: Record<string, string> = {
  workflow_call: 'another workflow file calls it',
  workflow_run: 'another workflow ends',
  workflow_dispatch: 'someone starts it by hand',
  schedule: 'the clock says so',
  issues: 'something happens to an issue',
  issue_comment: 'someone comments',
  pull_request_review: 'someone submits a review',
  pull_request_review_comment: 'someone comments on a line',
  push: 'someone pushes code or a tag',
  merge_group: 'a merge queue tests a change',
  release: 'someone publishes a release',
}

const ACTIONS: Record<string, string> = {
  labeled: 'someone adds a label',
  unlabeled: 'someone removes a label',
  closed: 'a pull request closes',
  reopened: 'a pull request opens again',
  review_requested: 'someone asks for a review',
  edited: 'someone edits a pull request',
  assigned: 'someone gets a pull request assigned',
}

/** Says in words when a workflow starts that no pull request moment can reach. */
function starters(workflow: Workflow, steps: ClaudeStep[]): string {
  const { events } = workflow
  const possible = Object.keys(events).flatMap((event) => {
    const actions = PULL_REQUEST_EVENTS.includes(event) ? typesOf(event, events[event]!)! : [undefined]
    return actions.filter(action => steps.some(claude => canStart(workflow, claude, event, action))).map(action => ({ event, action }))
  })
  if (possible.length === 0) {
    const isFiltered = Object.keys(events).every(event => PULL_REQUEST_EVENTS.includes(event) && readPullRequestFilter(events[event]!).answer === 'no')
    return isFiltered ? 'Claude never runs. The filters in this file leave out every pull request.' : 'Claude never runs. An `if` line in this file is always false.'
  }
  const names = possible.map(({ event, action }) => action === undefined ? STARTERS[event] ?? `GitHub sends \`${event}\`` : ACTIONS[action] ?? `a pull request gets \`${action}\``)
  return `A pull request does not start this file by itself. It can run when ${[...new Set(names)].join(', or when ')}.`
}

const FAILURES = {
  'github login': 'Every run fails. Claude cannot log in to GitHub.',
  'claude login': 'Every run fails. We found no login for Claude.',
  'event': 'Every run fails. Claude’s action does not accept this event.',
}

function summarize(workflow: Workflow, steps: ClaudeStep[], moments: MomentAnswer[]): string {
  const outcomes = Object.fromEntries(moments.map(({ id, outcome }) => [id, outcome])) as Partial<Record<MomentId, MomentAnswer['outcome']>>
  const isStarted = (id: MomentId) => outcomes[id] === 'runs' || outcomes[id] === 'maybe'
  if (!moments.some(({ id }) => isStarted(id))) {
    const fault = (['opened', 'pushed', 'ready', 'comment'] as const).map(id => reachedAt(workflow, steps, id)?.fault).find(Boolean)
    if (fault)
      return FAILURES[fault]
  }
  if (!isStarted('opened') && !isStarted('ready') && !isStarted('pushed')) {
    if (isStarted('comment'))
      return 'Claude waits until someone asks in a comment.'
    return outcomes.opened === 'waits' || outcomes.pushed === 'waits' ? 'Claude waits for a mention. It does not review on its own.' : 'Claude does not review on its own.'
  }
  if (outcomes.pushed === 'runs')
    return reachedAt(workflow, steps, 'pushed')?.limits.length ? 'Claude runs again on a push.' : 'Claude runs again on every push.'
  if (outcomes.pushed === 'maybe')
    return 'Claude may run again after a push.'
  if (outcomes.pushed === 'stops')
    return 'Claude reviews each pull request once.'
  const verb = outcomes.opened === 'runs' || (outcomes.opened !== 'maybe' && outcomes.ready === 'runs') ? 'runs' : 'may run'
  return `Claude ${verb} when ${isStarted('opened') ? 'a pull request opens' : 'a draft is ready'}, not on a push.`
}

/** Adds to a headline that the run cannot succeed. */
function withFault(headline: string, workflow: Workflow, steps: ClaudeStep[]): string {
  const faults = steps.map(claude => faultOf(workflow, claude, 'pull_request'))
  const isBroken = !/never runs/.test(headline) && faults.every(fault => fault === 'github login')
  return isBroken ? `${headline} A run then fails, because Claude cannot log in to GitHub.` : headline
}

function correct(workflow: Workflow, first: Reading): Correction | undefined {
  let current = workflow
  const changes: string[] = []
  let reading = first
  for (const repair of REPAIRS) {
    for (let index = 0; index < first.steps.length; index++) {
      const claude = reading.steps[index]
      const result = claude && repair({ workflow: current, claude, moments: reading.moments })
      if (!result)
        continue
      const parsed = parseWorkflow(result.text)
      // An edit that breaks the file is worse than no edit.
      if (parsed.status !== 'ok' || findClaudeSteps(parsed.workflow).length !== findClaudeSteps(current).length)
        continue
      current = parsed.workflow
      reading = read(current)
      if (!changes.includes(result.note))
        changes.push(result.note)
    }
  }
  return changes.length > 0 ? { text: current.text, changes } : undefined
}

export function checkWorkflow(input: string): Report {
  const parsed = parseWorkflow(input)
  if (parsed.status !== 'ok')
    return parsed
  const { workflow } = parsed
  const reading = read(workflow)
  const { steps, moments, isReached } = reading
  if (steps.length === 0) {
    const files = calledFiles(workflow)
    const file = files.find(name => /claude/i.test(name)) ?? files[0]
    return file ? { status: 'elsewhere', file } : { status: 'no-claude' }
  }
  return {
    status: 'checked',
    moments: isReached ? moments : undefined,
    summary: isReached ? summarize(workflow, steps, moments) : withFault(starters(workflow, steps), workflow, steps),
    followUp: isReached ? answerFollowUp(workflow, steps, moments) : undefined,
    setup: answerSetup(workflow, steps, moments),
    correction: correct(workflow, reading),
  }
}
