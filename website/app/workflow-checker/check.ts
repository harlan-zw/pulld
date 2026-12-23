import type { MomentId } from './events.ts'
import type { MomentAnswer } from './moments.ts'
import type { SetupAnswer } from './setup.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { answerFollowUp, answerMoments, reachedAt, typesOf } from './moments.ts'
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
}

/** Says in words when a workflow starts that no pull request moment can reach. */
function starters({ events }: Workflow, steps: ClaudeStep[]): string {
  if (steps.every(({ job }) => String(job.if).replace(/[\s${}]/g, '') === 'false'))
    return 'This file never runs. Its `if` line says false.'
  const hasType = (type: string) => ['pull_request', 'pull_request_target'].some(name => events[name] && typesOf(name, events[name])?.includes(type))
  const names = [hasType('labeled') && 'someone adds a label', hasType('closed') && 'a pull request closes', ...Object.keys(events).map(name => STARTERS[name])].filter(Boolean)
  return `A pull request does not start this file. It runs when ${names.length > 0 ? names.join(', or when ') : 'something else happens'}.`
}

function summarize(moments: MomentAnswer[]): string {
  const outcomes = Object.fromEntries(moments.map(({ id, outcome }) => [id, outcome]))
  const isStarted = (outcome: string | undefined) => outcome === 'runs' || outcome === 'maybe'
  if (!isStarted(outcomes.opened) && !isStarted(outcomes.ready) && !isStarted(outcomes.pushed))
    return isStarted(outcomes.comment) ? 'Claude waits until someone asks in a comment.' : 'Claude does not review on its own.'
  if (outcomes.pushed === 'runs')
    return 'Claude runs again on every push.'
  return outcomes.pushed === 'maybe' ? 'Claude may run again after a push.' : 'Claude runs once for each pull request.'
}

function correct(workflow: Workflow): Correction | undefined {
  let current = workflow
  const changes: string[] = []
  const count = read(workflow).steps.length
  for (const repair of REPAIRS) {
    for (let index = 0; index < count; index++) {
      const { steps, moments } = read(current)
      const claude = steps[index]
      const result = claude && repair({ workflow: current, claude, moments })
      if (!result)
        continue
      const parsed = parseWorkflow(result.text)
      // An edit that breaks the file is worse than no edit.
      if (parsed.status !== 'ok' || findClaudeSteps(parsed.workflow).length !== findClaudeSteps(current).length)
        continue
      current = parsed.workflow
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
  const { steps, moments, isReached } = read(workflow)
  if (steps.length === 0) {
    const files = calledFiles(workflow)
    const file = files.find(name => /claude/i.test(name)) ?? files[0]
    return file ? { status: 'elsewhere', file } : { status: 'no-claude' }
  }
  return {
    status: 'checked',
    moments: isReached ? moments : undefined,
    summary: isReached ? summarize(moments) : starters(workflow, steps),
    followUp: isReached ? answerFollowUp(workflow, steps, moments) : undefined,
    setup: answerSetup(workflow, steps, moments),
    correction: correct(workflow),
  }
}
