import type { Node } from './expression.ts'
import { LOST_CONDITION, parse, segmentsOf, visit } from './expression.ts'

/**
 * Finds what makes GitHub refuse a whole file.
 * Each list of names comes from `workflow-v1.0.json` in `@actions/workflow-parser`, which GitHub publishes.
 */

const ANYWHERE = ['github', 'inputs', 'vars']
const JOB = [...ANYWHERE, 'needs', 'strategy', 'matrix']
const STEP = [...JOB, 'secrets', 'steps', 'job', 'runner', 'env']
const ALL = [...STEP, 'jobs', 'insert']

interface Place {
  /** How a person would say it. */
  name: string
  values: string[]
  functions?: 'status' | 'files'
}

const JOB_PLACES: Record<string, Place> = {
  'if': { name: 'the `if` of a job', values: [...ANYWHERE, 'needs'], functions: 'status' },
  'strategy': { name: 'the `strategy` of a job', values: [...ANYWHERE, 'needs'] },
  'runs-on': { name: '`runs-on`', values: JOB },
  'name': { name: 'the `name` of a job', values: JOB },
  'concurrency': { name: 'the `concurrency` of a job', values: JOB },
  'env': { name: 'the `env` of a job', values: [...JOB, 'secrets'] },
  'timeout-minutes': { name: '`timeout-minutes` of a job', values: JOB },
  'continue-on-error': { name: '`continue-on-error` of a job', values: JOB },
  'outputs': { name: 'the `outputs` of a job', values: STEP },
}

const ANY_PLACE: Place = { name: 'an expression', values: ALL, functions: 'files' }

/** Smallest and largest number of values for each function. */
const FUNCTIONS: Record<string, [min: number, max: number]> = {
  contains: [2, 2],
  startswith: [2, 2],
  endswith: [2, 2],
  format: [1, 255],
  join: [1, 2],
  tojson: [1, 1],
  fromjson: [1, 1],
  case: [3, Infinity],
}
const STATUS = ['success', 'failure', 'always', 'cancelled']

function placeOf(path: string[]): Place {
  const [first, , key, index, stepKey] = path
  if (first === 'concurrency')
    return { name: 'the `concurrency` of a workflow', values: ANYWHERE }
  if (first === 'run-name')
    return { name: '`run-name`', values: ANYWHERE }
  if (first === 'env')
    return { name: 'the `env` of a workflow', values: [...ANYWHERE, 'secrets'] }
  if (first !== 'jobs' || key === undefined)
    return ANY_PLACE
  if (key === 'steps' && index !== undefined)
    return stepKey === 'if' ? { name: 'the `if` of a step', values: STEP.filter(name => name !== 'secrets'), functions: 'status' } : { name: 'a step', values: STEP, functions: 'files' }
  return JOB_PLACES[key] ?? ANY_PLACE
}

function problemIn(node: Node, place: Place): string | undefined {
  let problem: string | undefined
  visit(node, (part) => {
    if (part.type === 'name' && !place.values.includes(part.name.toLowerCase()))
      problem ??= ALL.includes(part.name.toLowerCase()) ? `GitHub does not allow \`${part.name}\` in ${place.name}.` : `GitHub does not know \`${part.name}\`.`
    if (part.type !== 'call')
      return
    const isStatus = STATUS.includes(part.name)
    if (isStatus || part.name === 'hashfiles') {
      const isAllowed = isStatus ? place.functions === 'status' : place.functions === 'files' || place.name === 'the `if` of a step'
      problem ??= isAllowed ? undefined : `GitHub does not allow \`${part.spelling}()\` in ${place.name}.`
      return
    }
    const limits = Object.hasOwn(FUNCTIONS, part.name) && FUNCTIONS[part.name]
    if (!limits)
      problem ??= `GitHub has no function \`${part.spelling}()\`.`
    else if (part.args.length < limits[0] || part.args.length > limits[1] || (part.name === 'case' && part.args.length % 2 === 0))
      problem ??= `The function \`${part.spelling}()\` has the wrong number of values.`
  })
  return problem
}

export interface Refusal {
  message: string
  /** Text to look for in the file, to find the line. */
  near: string
}

// eslint-disable-next-line no-template-curly-in-string -- A GitHub Actions expression.
const UNCLOSED = 'An expression starts with `${{` but has no `}}`.'

function checkText(text: string, path: string[]): Refusal | undefined {
  const place = placeOf(path)
  let source = text
  try {
    const expressions = segmentsOf(text).flatMap(segment => segment.type === 'expression' ? [segment.source] : [])
    if (place.name.startsWith('the `if`') && expressions.length === 0 && text.trim() && text !== LOST_CONDITION)
      expressions.push(text)
    for (source of expressions) {
      const problem = problemIn(parse(source), place)
      if (problem)
        return { message: problem, near: source.trim() }
    }
  }
  catch (error) {
    if (error instanceof SyntaxError)
      return { message: source === text && text.includes('{{') ? UNCLOSED : `This expression has a mistake: \`${source.trim()}\``, near: source.trim() }
    throw error
  }
}

function walk(value: unknown, path: string[]): Refusal | undefined {
  if (typeof value === 'string')
    return checkText(value, path)
  if (typeof value !== 'object' || value === null)
    return undefined
  for (const [key, entry] of Object.entries(value)) {
    const refusal = walk(entry, [...path, key])
    if (refusal)
      return refusal
  }
}

const EVENTS = 'branch_protection_rule check_run check_suite create delete deployment deployment_status discussion discussion_comment fork gollum image_version issue_comment issues label merge_group milestone page_build project project_card project_column public pull_request pull_request_comment pull_request_review pull_request_review_comment pull_request_target push registry_package release repository_dispatch schedule status watch workflow_call workflow_dispatch workflow_run'.split(' ')
const PULL_REQUEST_TYPES = 'assigned unassigned labeled unlabeled opened edited closed reopened synchronize converted_to_draft locked unlocked enqueued dequeued milestoned demilestoned ready_for_review review_requested review_request_removed auto_merge_enabled auto_merge_disabled stacked'.split(' ')
const TYPES: Record<string, string[]> = {
  pull_request: PULL_REQUEST_TYPES,
  pull_request_target: PULL_REQUEST_TYPES,
  issue_comment: ['created', 'edited', 'deleted'],
  pull_request_review: ['submitted', 'edited', 'dismissed'],
  pull_request_review_comment: ['created', 'edited', 'deleted'],
}

/** A wrong event, a wrong type, or a filter for an event that has none. */
function badEvent(on: unknown): Refusal | undefined {
  const events = typeof on === 'object' && on !== null && !Array.isArray(on) ? Object.entries(on) : [on ?? []].flat().map((name): [string, unknown] => [String(name), undefined])
  for (const [event, filter] of events) {
    if (!EVENTS.includes(event))
      return { message: `GitHub does not know the event \`${event}\`.`, near: event }
    const types = TYPES[event]
    if (!types || typeof filter !== 'object' || filter === null)
      continue
    const wrong = [(filter as { types?: unknown }).types ?? []].flat().map(String).find(type => !types.includes(type))
    if (wrong !== undefined)
      return { message: `GitHub does not know the type \`${wrong}\` for \`${event}\`.`, near: wrong }
    const extra = types !== PULL_REQUEST_TYPES && Object.keys(filter).find(key => key !== 'types')
    if (extra)
      return { message: `GitHub does not allow \`${extra}\` for \`${event}\`.`, near: `${extra}:` }
  }
}

const ROOT_KEYS = ['on', 'name', 'description', 'run-name', 'defaults', 'env', 'permissions', 'concurrency', 'jobs']

/** Jobs that wait for a job that does not exist, or for each other. */
function brokenNeeds(jobs: Record<string, unknown>): Refusal | undefined {
  const needs = Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, [(job as { needs?: unknown } | null)?.needs ?? []].flat().map(String)]))
  for (const [id, names] of Object.entries(needs)) {
    const missing = names.find(name => !(name in needs))
    if (missing)
      return { message: `The job \`${id}\` needs \`${missing}\`, but there is no such job.`, near: missing }
  }
  const done = new Set<string>()
  for (let left = Object.keys(needs); left.length > 0;) {
    const ready = left.filter(id => needs[id]!.every(name => done.has(name)))
    if (ready.length === 0)
      return { message: `The job \`${left[0]}\` waits for itself.`, near: `${left[0]}:` }
    ready.forEach(id => done.add(id))
    left = left.filter(id => !done.has(id))
  }
}

export function findRefusal(root: Record<string, unknown>): Refusal | undefined {
  const unexpected = Object.keys(root).find(key => !ROOT_KEYS.includes(key))
  if (unexpected)
    return { message: `GitHub does not know \`${unexpected}\` at the top of a workflow.`, near: `${unexpected}:` }
  const idle = Object.entries(root.jobs as Record<string, unknown>).find(([, job]) => typeof job === 'object' && job !== null && !('runs-on' in job) && !('uses' in job))
  if (idle)
    return { message: `The job \`${idle[0]}\` has no \`runs-on\`.`, near: `${idle[0]}:` }
  return badEvent(root.on) ?? walk(root, []) ?? brokenNeeds(root.jobs as Record<string, unknown>)
}
