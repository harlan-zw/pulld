import type { Document, YAMLError } from 'yaml'
import type { Scope, StatusFunctions, Truth, Unknown, Value } from './expression.ts'
import { isPair, isScalar, parseDocument, visit as visitYaml } from 'yaml'
import { evaluateCondition, fillIn, LOST_CONDITION, parse, pathOf, readable, segmentsOf, UNKNOWN, visit } from './expression.ts'
import { findRefusal } from './refusal.ts'

export type Mapping = Record<string, unknown>

export interface Workflow {
  text: string
  document: Document
  events: Record<string, Mapping>
  jobs: Record<string, Mapping>
  root: Mapping
}

/** `action` is Claude's own GitHub Action. `cli` is a script that calls `claude -p`. */
export type ClaudeStepKind = 'action' | 'base-action' | 'security-review' | 'cli'

export interface ClaudeStep {
  kind: ClaudeStepKind
  jobId: string
  job: Mapping
  index: number
  step: Mapping
  inputs: Record<string, string>
  /** Text after the @, such as v1, beta or a commit. */
  version: string
}

export type ParseResult
  = | { status: 'ok', workflow: Workflow }
    | { status: 'empty' }
    | { status: 'commented-out' }
    | { status: 'invalid', message: string, line: number | undefined }
    | { status: 'not-a-workflow' }

export function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asMapping(value: unknown): Mapping {
  return isMapping(value) ? value : {}
}

/** People paste from chats and pull requests, so drop a Markdown code fence around the file. */
function withoutFence(text: string): string {
  const fence = /^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(text)
  return fence ? `${fence[1]}\n` : text
}

function readEvents(on: unknown): Record<string, Mapping> {
  if (typeof on === 'string')
    return { [on]: {} }
  if (Array.isArray(on))
    return Object.fromEntries(on.map(name => [String(name), {}]))
  return Object.fromEntries(Object.entries(asMapping(on)).map(([name, filter]) => [name, Array.isArray(filter) ? { list: filter } : asMapping(filter)]))
}

/** Keeps the words of an unquoted `if: !x`, which `toJS` would drop. */
function keepLostConditions(document: Document): void {
  visitYaml(document, {
    Pair(_, pair) {
      if (isPair(pair) && isScalar(pair.key) && pair.key.value === 'if' && isScalar(pair.value) && pair.value.tag?.startsWith('!') && !pair.value.source)
        pair.value.value = LOST_CONDITION
    },
  })
}

function lineOf(text: string, near: string): number | undefined {
  const at = near ? text.indexOf(near.split('\n')[0]!) : -1
  return at === -1 ? undefined : text.slice(0, at).split('\n').length
}

/** Fills in anchors. `yaml` throws a ReferenceError for one that does not exist. */
function toData(document: Document): { data: unknown } | { problem: string } {
  try {
    return { data: document.toJS() }
  }
  catch (error) {
    if (!(error instanceof ReferenceError))
      throw error
    const name = /^Unresolved alias .*: (.*)$/.exec(error.message)?.[1]
    return { problem: name ? `The alias \`*${name}\` is not defined.` : error.message }
  }
}

export function parseWorkflow(input: string): ParseResult {
  const text = withoutFence(input.replaceAll('\r\n', '\n'))
  if (!text.trim())
    return { status: 'empty' }
  const document = parseDocument(text)
  const error: YAMLError | undefined = document.errors[0]
  if (error)
    return { status: 'invalid', message: error.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, ''), line: error.linePos?.[0].line }
  keepLostConditions(document)
  const read = toData(document)
  if ('problem' in read)
    return { status: 'invalid', message: read.problem, line: undefined }
  const root = read.data
  if (root === null || root === undefined)
    return { status: 'commented-out' }
  if (!isMapping(root) || !isMapping(root.jobs))
    return { status: 'not-a-workflow' }
  const refusal = findRefusal(root)
  if (refusal)
    return { status: 'invalid', message: refusal.message, line: lineOf(text, refusal.near) }
  return {
    status: 'ok',
    workflow: {
      text,
      document,
      root,
      events: readEvents(root.on),
      jobs: Object.fromEntries(Object.entries(root.jobs).map(([id, job]) => [id, asMapping(job)])),
    },
  }
}

const CLI = /(?:^|[\s;|&(`"'])(?:claude|@anthropic-ai\/claude-code(?:@[\w.-]+)?)\s(?:[^\n]|\\\n)*?(?:-p|--print)(?=[\s"'=]|$)/m
const USES: [ClaudeStepKind, RegExp][] = [
  ['base-action', /^anthropics\/(?:claude-code-base-action|claude-code-action\/base-action)@/i],
  ['security-review', /^anthropics\/claude-code-security-review@/i],
  // Some teams run their own copy of Claude's action.
  ['action', /^[\w.-]+\/claude-code-action@/i],
]

export function stepsOf(job: Mapping): Mapping[] {
  return Array.isArray(job.steps) ? job.steps.filter(isMapping) : []
}

function stepKind(step: Mapping): ClaudeStepKind | undefined {
  if (typeof step.uses === 'string') {
    const uses = step.uses
    return USES.find(([, pattern]) => pattern.test(uses))?.[0]
  }
  const run = typeof step.run === 'string' ? step.run.replace(/^\s*#.*$/gm, '') : ''
  return CLI.test(run) ? 'cli' : undefined
}

export function findClaudeSteps(workflow: Workflow): ClaudeStep[] {
  return Object.entries(workflow.jobs).flatMap(([jobId, job]) => stepsOf(job).flatMap((step, index) => {
    const kind = stepKind(step)
    if (!kind)
      return []
    const inputs = Object.fromEntries(Object.entries(asMapping(step.with)).map(([name, value]) => [name.toLowerCase(), value === null ? '' : String(value)]))
    return [{ kind, jobId, job, index, step, inputs, version: String(step.uses ?? '').split('@')[1]?.trim() ?? '' }]
  }))
}

/** Files that this one calls: another workflow, or an action in the same repository with Claude in its name. */
export function calledFiles(workflow: Workflow): string[] {
  const jobs = Object.values(workflow.jobs)
  const local = jobs.flatMap(stepsOf).map(({ uses }) => String(uses ?? '')).filter(uses => /^\.\/.*claude/i.test(uses))
  return [...local, ...jobs.flatMap(job => typeof job.uses === 'string' ? [job.uses] : [])]
}

/** The conditions that decide about one Claude step: its own, its job's, and those of the jobs before it. */
export function conditionsOf(workflow: Workflow, claude: ClaudeStep): string[] {
  const seen = new Set<string>()
  const add = (jobId: string) => {
    if (seen.has(jobId))
      return
    seen.add(jobId)
    needsOf(workflow.jobs[jobId]).forEach(add)
  }
  add(claude.jobId)
  return [claude.step.if, ...[...seen].map(id => workflow.jobs[id]?.if)].filter(value => value !== undefined && value !== null).map(String)
}

const COMMENT_BODY = /^github\.event\.(?:comment|review)\.body$/i

/**
 * Comments to try, from the words that the file compares a comment with.
 * One comment can need several of them, as in `contains(body, '@bot') && contains(body, 'please')`.
 */
export function commentsFor(workflow: Workflow, claude: ClaudeStep): string[] {
  const words: string[] = []
  for (const condition of [...conditionsOf(workflow, claude), ...Object.values(environmentOf(workflow, claude))]) {
    readable(() => {
      const segments = segmentsOf(condition).flatMap(segment => segment.type === 'expression' ? [segment.source] : [])
      for (const source of segments.length > 0 ? segments : [condition]) {
        visit(parse(source), (node) => {
          const parts = node.type === 'compare' ? [node.left, node.right] : node.type === 'call' ? node.args : []
          if (!parts.some(part => COMMENT_BODY.test(pathOf(part) ?? '')))
            return
          for (const part of parts) {
            // `contains(fromJSON('["/review", "/ask"]'), body)` lists several.
            const [literal] = part.type === 'call' ? part.args : [part]
            if (literal?.type === 'literal' && typeof literal.value === 'string' && literal.value.trim())
              words.push(...part.type === 'call' ? readable(() => [JSON.parse(literal.value as string)].flat().map(String), []) : [literal.value])
          }
        })
      }
    }, undefined)
  }
  const phrase = claude.inputs.trigger_phrase || '@claude'
  const all = [...new Set(words)]
  return [...new Set([`${phrase} review`, ...all, ...all.map(word => `${word} ${phrase}`), all.join(' '), [...all, phrase].join(' ')])]
}

/** The literal and expression values that a step can read as `env`. */
export function environmentOf(workflow: Workflow, claude: ClaudeStep): Record<string, string> {
  return Object.fromEntries([workflow.root.env, claude.job.env, claude.step.env].flatMap(env => Object.entries(asMapping(env)).map(([name, value]) => [name, String(value ?? '')])))
}

const STATUS_FUNCTION = /\b(?:always|failure|cancelled|success)\s*\(/i

function conditionOf(value: unknown, scope: Scope, status: StatusFunctions, doubts: string[]): Truth {
  if (value === undefined || value === null)
    return status.success ?? 'yes'
  if (value === LOST_CONDITION) {
    doubts.push(LOST_CONDITION)
    return 'maybe'
  }
  return typeof value === 'boolean' ? value ? 'yes' : 'no' : evaluateCondition(String(value), scope, status, doubts)
}

export function needsOf(job: Mapping | undefined): string[] {
  return [job?.needs ?? []].flat().map(String)
}

function both(first: Truth, second: Truth): Truth {
  return first === 'no' || second === 'no' ? 'no' : first === 'yes' && second === 'yes' ? 'yes' : 'maybe'
}

/** The result of a job that ran. It usually passes, but it can fail. */
const RESULT: Unknown = { kind: 'unknown', isFilled: true, equals: text => text === 'skipped' ? 'no' : 'maybe' }

interface JobAnswer {
  runs: Truth
  doubts: string[]
}

/** Whether a job starts for an event. A job that needs a skipped job is skipped too, unless its `if` says otherwise. */
function readJob(workflow: Workflow, jobId: string, scope: Scope, known: Map<string, JobAnswer>): JobAnswer {
  const cached = known.get(jobId)
  if (cached)
    return cached
  const job = workflow.jobs[jobId]
  const upstream = needsOf(job).map((id): [string, JobAnswer] => [id, readJob(workflow, id, scope, known)])
  const before = upstream.reduce<Truth>((answer, [, { runs }]) => both(answer, runs), 'yes')
  const needs: Scope = Object.fromEntries(upstream.map(([id, { runs }]) => [id, {
    result: runs === 'no' ? 'skipped' : runs === 'yes' ? RESULT : UNKNOWN,
    // An output of a skipped job is empty.
    outputs: runs === 'no' ? '' : UNKNOWN,
  }]))
  const doubts: string[] = []
  const own = conditionOf(job?.if, { ...scope, needs }, { success: before }, doubts)
  // Without a status function, GitHub adds `success() &&` in front.
  const isOwnDecision = typeof job?.if === 'string' && STATUS_FUNCTION.test(job.if)
  const runs = isOwnDecision ? own : both(before, own)
  const isInherited = !isOwnDecision && before === 'maybe'
  const answer = { runs, doubts: runs === 'maybe' ? [...doubts, ...isInherited ? upstream.flatMap(([, { doubts }]) => doubts) : []] : [] }
  known.set(jobId, answer)
  return answer
}

/** The `env` values that a condition can read, such as a flag for a missing secret. */
function withEnvironment(workflow: Workflow, claude: ClaudeStep, scope: Scope): Scope {
  const env = Object.entries(environmentOf(workflow, claude)).map(([name, value]): [string, Value] => {
    const filled = readable(() => fillIn(value, scope), UNKNOWN)
    // Every `env` value is a text.
    return [name, filled === null ? '' : typeof filled === 'boolean' || typeof filled === 'number' ? String(filled) : filled]
  })
  return { ...scope, env: Object.fromEntries(env) }
}

export interface StepAnswer {
  starts: Truth
  doubts: string[]
}

/** Whether a Claude step starts. The scopes are the people who may be behind one event. */
export function readStep(workflow: Workflow, claude: ClaudeStep, scopes: Scope[]): StepAnswer {
  const answers = scopes.map((scope) => {
    const job = readJob(workflow, claude.jobId, scope, new Map())
    const doubts: string[] = []
    const own = conditionOf(claude.step.if, withEnvironment(workflow, claude, scope), {}, doubts)
    const starts = both(job.runs, own)
    return { starts, doubts: starts === 'maybe' ? [...job.doubts, ...doubts] : [] }
  })
  const [first] = answers
  const isSame = answers.every(({ starts }) => starts === first?.starts)
  return { starts: isSame ? first?.starts ?? 'no' : 'maybe', doubts: [...new Set([...isSame ? [] : ['github.actor'], ...answers.flatMap(({ doubts }) => doubts)])] }
}
