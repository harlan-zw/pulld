import type { Answer, Moment, StatusAnswers } from './conditions.ts'
import type { SourceId } from './facts.ts'
import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { all, answerCondition, NO, perhaps, YES } from './conditions.ts'
import { isMapping } from './workflow.ts'

/** Whether GitHub starts a step. */
export interface Start extends Answer {
  /** Names the branches, such as "for pull requests into `main`". */
  limit?: string
  /** Why it does not start. */
  reason?: { text: string, source: SourceId }
}

export const PULL_REQUEST_EVENTS = ['pull_request', 'pull_request_target']
/** What a type means to a person. */
const TYPE_WORDS: Record<string, string> = { opened: 'a new pull request', synchronize: 'a push', ready_for_review: 'a draft that becomes ready' }
const DEFAULT_TYPES = ['opened', 'synchronize', 'reopened']

interface Filter { 'types'?: string[], 'branches'?: string[], 'branches-ignore'?: string[], 'paths'?: string[], 'paths-ignore'?: string[] }

export function filterOf({ template }: Workflow, event: string): Filter | undefined {
  return template.events[event] as Filter | undefined
}

export function typesOf(filter: Filter): string[] {
  return filter.types ?? DEFAULT_TYPES
}

/** The names that we read: `main`, `release/1.0`, `release/**`, `*` and `**`. */
const PLAIN_NAME = /^(?!refs\/|origin\/)(?:[\w.-]*\w\/)*(?:[\w.-]*\w|\*{1,2})$/

function readFilter(filter: Filter): Start {
  const { branches, 'branches-ignore': ignored, paths, 'paths-ignore': ignoredPaths } = filter
  if ((branches && ignored) || (paths && ignoredPaths))
    return perhaps('two filters (GitHub’s docs do not allow both)')
  if (String(ignored) === '**' || String(ignoredPaths) === '**')
    return { ...NO, reason: { text: 'The filters leave out every pull request.', source: 'filters' } }
  if (ignored || (branches && !(branches.length > 0 && branches.every(name => PLAIN_NAME.test(name)))))
    return perhaps(`the \`${ignored ? 'branches-ignore' : 'branches'}\` filter`)
  if ((paths && String(paths) !== '**') || ignoredPaths)
    return perhaps(`the \`${paths ? 'paths' : 'paths-ignore'}\` filter`)
  return branches && !branches.includes('**') ? { ...YES, limit: `for pull requests into ${branches.map(name => `\`${name}\``).join(' or ')}` } : YES
}

/** Parts of a job that can hold it back, and that the file does not decide. */
function holdsOf(workflow: Workflow, id: string): string[] {
  const job = workflow.jobs[id]!
  const strategy = job.strategy as Mapping | undefined
  const matrix = strategy?.matrix
  const isPlainMatrix = isMapping(matrix) && !('exclude' in matrix) && Object.values(matrix).every(values => Array.isArray(values) && values.length > 0 && !JSON.stringify(values).includes('${{'))
  const limits = [job, ...Array.isArray(job.steps) ? job.steps as Mapping[] : []].map(part => part['timeout-minutes'] ?? 1)
  return [
    ...job.uses ? [`the file that the job \`${id}\` calls`] : [],
    ...job.environment ? [`the environment of the job \`${id}\` (it can wait for a person)`] : [],
    ...strategy && !isPlainMatrix ? [`the matrix of the job \`${id}\``] : [],
    ...job.concurrency && workflow.root.concurrency ? ['two `concurrency` groups (they can block each other)'] : [],
    ...job.concurrency && strategy ? [`the \`concurrency\` group that the jobs of \`${id}\` share`] : [],
    ...limits.some(limit => !(Number(limit) > 0)) ? ['`timeout-minutes`'] : [],
  ]
}

interface JobStart extends Answer {
  /** Everything that can hold back this job or a job before it. */
  holds: string[]
  /** A job before this one is skipped, or can be. */
  isAfterSkipped: boolean
}

/** `written` is the line in the file. `expression` is what GitHub's parser made of it. */
function answerIf(written: unknown, expression: string, moment: Moment, status: StatusAnswers): Answer {
  // GitHub's parser reads `${{ '' }}` as no condition, but its evaluator reads it as false.
  const isLost = expression === 'success()' && Boolean(written) && !String(written).includes('success')
  return isLost ? perhaps('an `if` line with an empty expression') : answerCondition(expression, moment, status)
}

const NORMAL = { success: YES, always: YES, cancelled: NO, failure: perhaps('`failure()`') }

function startJobs(workflow: Workflow, moment: Moment): (id: string) => JobStart {
  const known = new Map<string, JobStart>()
  return function start(id: string): JobStart {
    const before = known.get(id)
    if (before)
      return before
    const job = workflow.template.jobs.find(entry => entry.id.value === id)!
    const needs = (job.needs ?? []).map(need => ({ id: need.value, ...start(need.value) }))
    const isAfterSkipped = needs.some(need => need.isAfterSkipped || need.truth !== 'yes')
    const success = all([
      ...needs.map(need => need.truth === 'perhaps' ? perhaps(`the job \`${need.id}\``) : need),
      // GitHub looks further back than the last job, so one that always runs does not save the next one.
      ...needs.some(need => need.isAfterSkipped) ? [perhaps('a job further back that can be skipped')] : [],
    ])
    const holds = [...needs.flatMap(need => need.holds), ...holdsOf(workflow, id)]
    const answer = all([answerIf(workflow.jobs[id]!.if, job.if.expression, moment, { ...NORMAL, success }), ...holds.length > 0 ? [perhaps(...new Set(holds))] : []])
    const result: JobStart = { ...answer, holds, isAfterSkipped }
    known.set(id, result)
    return result
  }
}

/** Whether a step starts for one event of a pull request. */
function startAt(workflow: Workflow, claude: ClaudeStep, moment: Moment): Start {
  const filter = filterOf(workflow, moment.event)
  if (!filter || !typesOf(filter).includes(moment.action))
    return { ...NO, reason: { text: `The file does not listen for ${TYPE_WORDS[moment.action]} (\`${moment.action}\`).`, source: 'pullRequest' } }
  const filtered = readFilter(filter)
  if (filtered.truth === 'no')
    return filtered
  const job = startJobs(workflow, moment)(claude.jobId)
  const templateJob = workflow.template.jobs.find(entry => entry.id.value === claude.jobId)!
  const step = 'steps' in templateJob ? templateJob.steps[claude.index] : undefined
  const isReadable = workflow.document.warnings.length === 0
  const answer = all([
    filtered,
    job,
    step?.if ? answerIf(claude.step.if, step.if.expression, moment, NORMAL) : YES,
    ...isReadable ? [] : [perhaps('a line with `!` and no quotes (YAML reads it in its own way)')],
  ])
  if (answer.truth === 'no')
    return { ...NO, reason: { text: 'An `if` line keeps it from starting.', source: 'conditions' } }
  return { ...answer, ...filtered.limit && { limit: filtered.limit } }
}

/** A file can use both pull request events. The first one that starts the step decides. */
export function startOf(workflow: Workflow, claude: ClaudeStep, action: string, isDraft = false): Start {
  const starts = PULL_REQUEST_EVENTS.filter(event => filterOf(workflow, event)).map(event => startAt(workflow, claude, { event, action, isDraft }))
  return starts.find(({ truth }) => truth === 'yes') ?? starts.find(({ truth }) => truth === 'perhaps') ?? starts[0] ?? NO
}
