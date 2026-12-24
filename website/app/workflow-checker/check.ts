import type { Inside } from './action.ts'
import type { Truth } from './conditions.ts'
import type { SourceId } from './facts.ts'
import type { Start } from './starts.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { allowsLineComments, LINE_TOOL, readAction, readPlugin, tracksProgress } from './action.ts'
import { all, any } from './conditions.ts'
import { REPAIRS } from './repair.ts'
import { filterOf, PULL_REQUEST_EVENTS, startOf, typesOf } from './starts.ts'
import { filesCalledBy, findClaudeSteps, readWorkflow } from './workflow.ts'

export type QuestionId = 'opened' | 'pushed' | 'draft' | 'posted'

export interface Answer {
  id: QuestionId
  truth: Truth
  text: string
  source: SourceId
}

export interface Correction {
  text: string
  changes: string[]
}

export type Report
  = | { status: 'empty' }
    /** GitHub's published rules do not accept a line, so we answer nothing. */
    | { status: 'refused', message: string, line: number | undefined }
    /** Nothing in the file is Claude's action. Other workflow files that it calls are named. */
    | { status: 'no-claude', files: string[] }
    /** No pull request event starts the file. */
    | { status: 'idle', events: string[] }
    | { status: 'checked', summary: string, answers: Answer[], correction: Correction | undefined }

/** Everything that we know about one Claude step. */
export interface StepReading {
  claude: ClaudeStep
  inside: Inside
  opened: Start
  pushed: Start
  draftOpened: Start
  draftPushed: Start
  ready: Start
}

function readStep(workflow: Workflow, claude: ClaudeStep): StepReading {
  const at = (action: string, isDraft = false) => startOf(workflow, claude, action, isDraft)
  return { claude, inside: readAction(workflow, claude), opened: at('opened'), pushed: at('synchronize'), draftOpened: at('opened', true), draftPushed: at('synchronize', true), ready: at('ready_for_review') }
}

type Draft = Omit<Answer, 'id'>

function depends(doubts: string[]): string {
  const [last, ...rest] = doubts.toReversed()
  return `It depends on ${rest.length > 0 ? `${rest.toReversed().join(', ')} and ${last}` : last}.`
}

/** The answer when nothing about the plugin matters: GitHub starts the step, and the action does its work. */
function answerRun({ inside }: StepReading, start: Start, words = ''): Draft {
  const { truth, doubts } = all([start, inside])
  if (truth === 'no') {
    const { text, source } = (start.truth === 'no' ? start.reason : inside.reason)!
    return { truth, text: `No. ${text}`, source }
  }
  if (truth === 'perhaps')
    return { truth, text: `Perhaps. ${depends(doubts)}`, source: start.truth === 'perhaps' ? 'conditions' : 'inputs' }
  const parts = [words, start.limit].filter(Boolean).join(', ')
  return { truth, text: parts ? `Yes, ${parts}.` : 'Yes.', source: 'prompt' }
}

function answerPush(workflow: Workflow, reading: StepReading): Draft {
  const { claude, inside, pushed } = reading
  const plugin = readPlugin(claude)
  if (pushed.truth === 'no' && workflow.template.events.push)
    return { truth: 'no', text: 'No. Claude’s action does not accept the event `push`. Such a run ends with an error.', source: 'eventNames' }
  if (!plugin || pushed.truth === 'no' || inside.truth !== 'yes')
    return answerRun(reading, pushed)
  if (!plugin.isAlone)
    return { truth: 'perhaps', text: 'Perhaps. It depends on how Claude reads the review command with everything else in this step.', source: 'plugin' }
  if (plugin.posts)
    return { truth: 'perhaps', text: 'Perhaps. The run starts, but Anthropic’s review plugin stops when Claude has already commented on the pull request.', source: 'plugin' }
  return pushed.truth === 'yes' ? { ...answerRun(reading, pushed), text: 'Yes. Each push gets a full review. This file posts no comment, so nothing tells Claude that it has reviewed before.', source: 'plugin' } : answerRun(reading, pushed)
}

function answerDraft(reading: StepReading): Draft {
  const { claude, inside, opened, draftOpened, draftPushed, ready } = reading
  const plugin = readPlugin(claude)
  const start = any([draftOpened, draftPushed])
  const readyTruth = all([ready, inside]).truth
  const later = readyTruth === 'yes' ? ' Claude runs when it becomes ready.' : readyTruth === 'no' && inside.truth !== 'no' && opened.truth === 'yes' ? ' Nothing starts when it becomes ready, either.' : ''
  if (plugin && inside.truth === 'yes' && start.truth !== 'no') {
    return plugin.isAlone
      ? { truth: 'no', text: `No. The run starts, but Anthropic’s review plugin stops on a draft.${later}`, source: 'plugin' }
      : { truth: 'perhaps', text: 'Perhaps. Anthropic’s review plugin stops on a draft, but this step gives Claude more to do.', source: 'plugin' }
  }
  if (start.truth === 'no') {
    const answer = answerRun(reading, draftOpened.reason?.source === 'conditions' ? draftOpened : draftPushed)
    return { ...answer, text: `${answer.text}${later}` }
  }
  const isBoth = draftOpened.truth === draftPushed.truth
  const first = draftOpened.truth === start.truth ? draftOpened : draftPushed
  return answerRun(reading, { ...start, ...first.limit && { limit: first.limit } }, isBoth ? 'when it opens and on each push' : draftOpened.truth === 'yes' ? 'when it opens' : 'on a push')
}

function answerPosted({ claude, inside }: StepReading): Draft {
  const { inputs } = claude
  const plugin = readPlugin(claude)
  if (inside.fault)
    return { truth: 'no', text: 'No. Claude does no work then.', source: inside.reason!.source }
  if (inside.truth === 'perhaps')
    return { truth: 'perhaps', text: `Perhaps. ${depends(inside.doubts)}`, source: 'inputs' }
  if (inputs.github_token)
    return { truth: 'perhaps', text: 'Perhaps. It depends on what the token in `github_token` may do.', source: 'githubLogin' }
  if (tracksProgress(inputs))
    return { truth: 'yes', text: 'Yes. With `track_progress`, the action writes a comment and updates it.', source: 'progress' }
  if (plugin?.isAlone && !inputs.settings) {
    if (!plugin.posts)
      return { truth: 'no', text: 'No. Anthropic’s review plugin posts nothing without `--comment`. The review stays in the log.', source: 'plugin' }
    return allowsLineComments(claude) === 'yes'
      ? { truth: 'yes', text: 'Yes. As comments on lines, or as one comment when Claude finds nothing.', source: 'plugin' }
      : { truth: 'perhaps', text: `Perhaps. Comments on lines need the tool \`${LINE_TOOL}\` in \`claude_args\`.`, source: 'lineComments' }
  }
  return { truth: 'perhaps', text: 'Perhaps. The action posts nothing by itself. Claude posts what your prompt asks for, when a tool allows it.', source: 'trigger' }
}

const STRONGEST: Truth[] = ['yes', 'perhaps', 'no']

/** With more than one Claude step, one yes is enough, except for what shows up. */
function combine(id: QuestionId, answers: { jobId: string, draft: Draft }[]): Answer {
  const truths = new Set(answers.map(({ draft }) => draft.truth))
  if (id === 'posted' && truths.size > 1)
    return { id, truth: 'perhaps', text: `Perhaps. The jobs ${answers.map(({ jobId }) => `\`${jobId}\``).join(' and ')} differ.`, source: 'inputs' }
  const best = answers.toSorted((a, b) => STRONGEST.indexOf(a.draft.truth) - STRONGEST.indexOf(b.draft.truth))[0]!
  const isShared = answers.length === 1 || best.draft.truth === 'no'
  return { id, ...best.draft, ...!isShared && { text: `${best.draft.text} This is the job \`${best.jobId}\`.` } }
}

function summarize(answers: Answer[]): string {
  const { opened, pushed, posted } = Object.fromEntries(answers.map(({ id, truth }) => [id, truth])) as Record<QuestionId, Truth>
  const RUNS: Record<`${Truth} ${Truth}`, string> = {
    'yes yes': 'Claude runs when a pull request opens, and again on a push.',
    'yes no': 'Claude runs when a pull request opens, but not on a push.',
    'yes perhaps': 'Claude runs when a pull request opens. On a push, it depends.',
    'no yes': 'Claude runs on a push, but not when a pull request opens.',
    'no no': answers.some(({ id, text }) => id === 'draft' && text.includes('Claude runs when it becomes ready')) ? 'Claude runs only when a draft becomes ready.' : 'Claude does not run when your team opens or changes a pull request.',
    'no perhaps': 'Claude does not run when a pull request opens. On a push, it depends.',
    'perhaps yes': 'Claude runs on a push. When a pull request opens, it depends.',
    'perhaps no': 'Perhaps Claude runs when a pull request opens, but not on a push.',
    'perhaps perhaps': 'Perhaps Claude runs. This file leaves something open.',
  }
  const runs = RUNS[`${opened} ${pushed}`]
  return posted === 'no' && (opened !== 'no' || pushed !== 'no') ? `${runs} The review does not show up.` : runs
}

function eventsOf(workflow: Workflow): string[] {
  return Object.keys(workflow.template.events).map((event) => {
    const types = PULL_REQUEST_EVENTS.includes(event) ? typesOf(filterOf(workflow, event)!) : []
    return `\`${event}\`${types.length > 0 ? ` (${types.map(type => `\`${type}\``).join(', ')})` : ''}`
  })
}

function listensToPullRequests(workflow: Workflow): boolean {
  return PULL_REQUEST_EVENTS.some(event => ['opened', 'synchronize', 'ready_for_review'].some(type => filterOf(workflow, event) && typesOf(filterOf(workflow, event)!).includes(type)))
}

function readAnswers(workflow: Workflow): { readings: StepReading[], answers: Answer[] } {
  const everyStep = findClaudeSteps(workflow).map(claude => readStep(workflow, claude))
  const started = everyStep.filter(({ opened, pushed, draftOpened, draftPushed, ready }) => any([opened, pushed, draftOpened, draftPushed, ready]).truth !== 'no')
  const readings = started.length > 0 ? started : everyStep
  const ask = (id: QuestionId, answer: (reading: StepReading) => Draft) => combine(id, readings.map(reading => ({ jobId: reading.claude.jobId, draft: answer(reading) })))
  return {
    readings,
    answers: [
      ask('opened', reading => answerRun(reading, reading.opened)),
      ask('pushed', reading => answerPush(workflow, reading)),
      ask('draft', answerDraft),
      started.length > 0 ? ask('posted', answerPosted) : { id: 'posted', truth: 'no', text: 'No. Claude does no work then.', source: 'pullRequest' },
    ],
  }
}

async function correct(workflow: Workflow, first: StepReading[]): Promise<Correction | undefined> {
  let current = { workflow, readings: first }
  const changes: string[] = []
  for (const repair of REPAIRS) {
    for (let index = 0; index < first.length; index++) {
      const reading = current.readings[index]
      const result = reading && repair(current.workflow, reading)
      if (!result)
        continue
      const next = await readWorkflow(result.text)
      // An edit that GitHub's parser does not accept is worse than no edit.
      if (next.status !== 'ok')
        continue
      const { readings } = readAnswers(next.workflow)
      if (readings.length !== first.length)
        continue
      current = { workflow: next.workflow, readings }
      if (!changes.includes(result.note))
        changes.push(result.note)
    }
  }
  return changes.length > 0 ? { text: current.workflow.text, changes } : undefined
}

export async function checkWorkflow(input: string): Promise<Report> {
  const reading = await readWorkflow(input)
  if (reading.status !== 'ok')
    return reading
  const { workflow } = reading
  if (findClaudeSteps(workflow).length === 0)
    return { status: 'no-claude', files: filesCalledBy(workflow) }
  if (!listensToPullRequests(workflow))
    return { status: 'idle', events: eventsOf(workflow) }
  const { readings, answers } = readAnswers(workflow)
  return { status: 'checked', summary: summarize(answers), answers, correction: await correct(workflow, readings) }
}
