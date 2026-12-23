import type { Truth } from './expression.ts'
import type { Level, SetupAnswer } from './setup.ts'
import type { SourceId } from './sources.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { isReview } from './claude.ts'
import { COMMENT_EVENTS, exampleScope, PULL_REQUEST_EVENTS } from './events.ts'
import { evaluate, fillIn, readable, segmentsOf, textOf, truth, UNKNOWN } from './expression.ts'
import { reachedAt } from './moments.ts'
import { isMapping } from './workflow.ts'

export function hasConcurrency(workflow: Workflow, claude: ClaudeStep): boolean {
  return workflow.root.concurrency !== undefined || claude.job.concurrency !== undefined
}

interface Setting {
  isWholeWorkflow: boolean
  /** The name of the group for one run, or undefined when the file does not show it. */
  nameFor: (event: string, pull: number, run: number) => string | undefined
  cancels: (event: string) => Truth
  keepsEveryRun: boolean
}

function settingsOf(workflow: Workflow, claude: ClaudeStep): Setting[] {
  return [workflow.root.concurrency, claude.job.concurrency].flatMap((value, index) => {
    if (value === undefined || value === null)
      return []
    const group = String(isMapping(value) ? value.group ?? '' : value)
    const cancel = isMapping(value) ? value['cancel-in-progress'] ?? false : false
    return [{
      isWholeWorkflow: index === 0,
      nameFor: (event, pull, run) => textOf(readable(() => fillIn(group, exampleScope(event, pull, run)), UNKNOWN))?.toLowerCase(),
      cancels: (event) => {
        const [first] = segmentsOf(String(cancel))
        return first?.type === 'expression' ? truth(evaluate(first.source, exampleScope(event, 1, 2))) : String(cancel) === 'true' ? 'yes' : 'no'
      },
      keepsEveryRun: isMapping(value) && value.queue === 'max',
    }]
  })
}

interface Verdict {
  level: Level
  text: string
  source?: SourceId
}

/** Compares the group names of real runs: one pull request twice, two pull requests, and a comment. */
function judge(setting: Setting, workflow: Workflow, events: string[], isPushed: boolean): Verdict | undefined {
  const { nameFor, cancels } = setting
  const names = events.map(event => ({ event, first: nameFor(event, 1, 1), again: nameFor(event, 1, 2), other: nameFor(event, 2, 1), cancels: cancels(event) }))
  const shared = names.filter(({ first, other }) => first !== undefined && first === other)
  if (shared.some(({ cancels }) => cancels !== 'no'))
    return { level: 'change', text: 'All pull requests share one group, so a run for one stops the review of another. Put the pull request number in the group.' }
  if (shared.length > 0)
    return { level: 'change', text: `All pull requests share one group, so only one review runs at a time.${setting.keepsEveryRun ? '' : ' GitHub drops a waiting run when a newer one arrives.'} Put the pull request number in the group.` }

  const comments = setting.isWholeWorkflow ? COMMENT_EVENTS.filter(event => workflow.events[event] && cancels(event) === 'yes') : []
  if (comments.some(event => nameFor(event, 1, 1) !== undefined && nameFor(event, 1, 1) === nameFor(event, 2, 1)))
    return { level: 'change', text: 'All comments share one group, so a comment on one pull request can stop a run on another. Add `github.event.issue.number` to the group.', source: 'issueComment' }
  const isStoppedByComment = ({ first }: { first?: string }) => first !== undefined && comments.some(event => nameFor(event, 1, 2) === first)
  if (names.some(name => PULL_REQUEST_EVENTS.includes(name.event) && isStoppedByComment(name)))
    return { level: 'change', text: 'Any new comment on the pull request stops a review that is still going, because comments share the group.' }
  if (names.some(isStoppedByComment))
    return { level: 'change', text: 'When Claude works on a comment, any new comment on the pull request stops it, because comments share the group.' }

  if (!isPushed)
    return undefined
  if (names.some(({ first, cancels }) => first === undefined || cancels === 'maybe'))
    return { level: 'unknown', text: 'This file decides which old runs to stop, from values that it does not show.' }
  if (names.some(({ first, again }) => first !== again))
    return { level: 'change', text: 'Every run gets a group of its own, so nothing stops and both runs go on. Put the pull request number in the group.' }
  return names.every(({ cancels }) => cancels === 'yes')
    ? { level: 'good', text: 'The old run stops and the new one starts.' }
    : { level: 'change', text: 'The second run waits until the first one ends. Set `cancel-in-progress: true` to stop the old one.' }
}

export function answerConcurrency(workflow: Workflow, claude: ClaudeStep): SetupAnswer | undefined {
  const base = { id: 'concurrency', topic: 'Runs that overlap', source: 'concurrency' as const }
  const pushed = reachedAt(workflow, [claude], 'pushed')
  const isPushed = Boolean(pushed && pushed.outcome !== 'waits' && !pushed.fault)
  if (!hasConcurrency(workflow, claude))
    return isPushed && isReview(workflow, claude) ? { ...base, level: 'change', text: 'After two quick pushes, both runs go on. You pay for a run on code that is already old.' } : undefined
  const reached = (['opened', 'pushed', 'ready', 'comment'] as const).flatMap(id => reachedAt(workflow, [claude], id)?.event.event ?? [])
  const verdicts = settingsOf(workflow, claude).flatMap(setting => judge(setting, workflow, [...new Set(reached)], isPushed) ?? [])
  // One group that shares too much is a problem. One group that stops the old run is enough.
  const shared = verdicts.find(({ text }) => /share/.test(text))
  const best = shared ?? verdicts.find(({ level }) => level === 'good') ?? verdicts[0]
  return best && { ...base, ...best }
}
