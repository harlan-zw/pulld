import type { Document, YAMLError } from 'yaml'
import type { Scope, Truth, Value } from './expression.ts'
import { parseDocument } from 'yaml'
import { evaluate, evaluateCondition, readable, textOf, UNKNOWN } from './expression.ts'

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

/** GitHub refuses the whole file when one expression has a typing mistake. */
function brokenExpression(value: unknown, key = ''): string | undefined {
  if (typeof value === 'string') {
    const inner = [...value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map(match => match[1]!)
    return [...inner, ...key === 'if' && inner.length === 0 ? [value] : []].find(text => readable(() => evaluate(text, {}), undefined) === undefined)?.trim()
  }
  if (typeof value !== 'object' || value === null)
    return undefined
  for (const [name, entry] of Object.entries(value)) {
    const broken = brokenExpression(entry, name)
    if (broken !== undefined)
      return broken
  }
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
  const read = toData(document)
  if ('problem' in read)
    return { status: 'invalid', message: read.problem, line: undefined }
  const root = read.data
  if (root === null || root === undefined)
    return { status: 'commented-out' }
  if (!isMapping(root) || !isMapping(root.jobs))
    return { status: 'not-a-workflow' }
  const broken = brokenExpression(root)
  if (broken !== undefined) {
    const at = text.indexOf(broken)
    return { status: 'invalid', message: `This expression has a mistake: \`${broken}\``, line: at > 0 ? text.slice(0, at).split('\n').length : undefined }
  }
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

/** The comments that the file waits for, such as `@claude review` or `/review`. */
export function commentsFor(workflow: Workflow, claude: ClaudeStep): string[] {
  const conditions = [claude.step.if, ...Object.values(workflow.jobs).map(job => job.if)].map(String).join('\n')
  const named = [...conditions.matchAll(/(?<!!\s*)(?:contains|startsWith)\(\s*github\.event\.comment\.body\s*,\s*'([^']+)'/gi)].map(match => match[1]!.trim())
  const phrase = claude.inputs.trigger_phrase || '@claude'
  return [...new Set([`${phrase} review`, ...named])]
}

/** The literal and expression values that a step can read as `env`. */
export function environmentOf(workflow: Workflow, claude: ClaudeStep): Record<string, string> {
  return Object.fromEntries([workflow.root.env, claude.job.env, claude.step.env].flatMap(env => Object.entries(asMapping(env)).map(([name, value]) => [name, String(value ?? '')])))
}

const STATUS_FUNCTION = /\b(?:always|failure|cancelled|success)\s*\(/i

function conditionOf(value: unknown, scope: Scope): Truth {
  if (value === undefined || value === null)
    return 'yes'
  if (typeof value === 'boolean')
    return value ? 'yes' : 'no'
  return readable(() => evaluateCondition(String(value), scope), 'maybe')
}

function both(first: Truth, second: Truth): Truth {
  return first === 'no' || second === 'no' ? 'no' : first === 'yes' && second === 'yes' ? 'yes' : 'maybe'
}

/** Whether a job starts for an event. A job that needs a skipped job is skipped too, unless its `if` says otherwise. */
export function jobRuns(workflow: Workflow, jobId: string, scope: Scope, seen: string[] = []): Truth {
  const job = workflow.jobs[jobId]
  if (!job || seen.includes(jobId))
    return 'no'
  const needs = [job.needs ?? []].flat().map(String)
  const upstream = needs.map((id): [string, Truth] => [id, jobRuns(workflow, id, scope, [...seen, jobId])])
  const needed: Scope = Object.fromEntries(upstream.map(([id, runs]) => [id, {
    result: runs === 'no' ? 'skipped' : runs === 'yes' ? 'success' : UNKNOWN,
    outputs: runs === 'no' ? emptyOutputs(workflow.jobs[id]) : UNKNOWN,
  }]))
  const own = conditionOf(job.if, { ...scope, needs: needed })
  const ignoresUpstream = typeof job.if === 'string' && STATUS_FUNCTION.test(job.if)
  return ignoresUpstream ? own : upstream.reduce((answer, [, runs]) => both(answer, runs), own)
}

/** An output of a skipped job is empty. */
function emptyOutputs(job: Mapping | undefined): Scope {
  return Object.fromEntries(Object.keys(asMapping(job?.outputs)).map(name => [name, '']))
}

/** The `env` values that a condition can read, such as a flag for a missing secret. */
function withEnvironment(workflow: Workflow, claude: ClaudeStep, scope: Scope): Scope {
  const env = Object.entries(environmentOf(workflow, claude)).map(([name, value]): [string, Value] => {
    const expression = /^\s*\$\{\{([\s\S]*?)\}\}\s*$/.exec(value)?.[1]
    if (!expression)
      return [name, value.includes('${{') ? UNKNOWN : value]
    return [name, readable(() => textOf(evaluate(expression, scope)) ?? evaluate(expression, scope), UNKNOWN)]
  })
  return { ...scope, env: Object.fromEntries(env) }
}

export function stepRuns(workflow: Workflow, claude: ClaudeStep, scopes: Scope[]): Truth {
  const answers = new Set(scopes.map(scope => both(jobRuns(workflow, claude.jobId, scope), conditionOf(claude.step.if, withEnvironment(workflow, claude, scope)))))
  return answers.size === 1 ? [...answers][0]! : 'maybe'
}
