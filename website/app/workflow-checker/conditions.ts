import type { Expr } from '@actions/expressions/ast'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'
import { Binary, ContextAccess, FunctionCall, Grouping, IndexAccess, Literal, Logical, Unary } from '@actions/expressions/ast'

/**
 * Answers a condition when the file does not show every value.
 *
 * GitHub's own parser and evaluator do the work. We only add the third answer: `perhaps`,
 * for each part that uses a value outside the closed list below.
 */

export type Truth = 'yes' | 'no' | 'perhaps'

/** A person with write access does something with a branch of the same repository. */
export interface Moment {
  event: string
  action: string
  isDraft: boolean
}

export interface Answer {
  truth: Truth
  /** What a `perhaps` depends on. */
  doubts: string[]
}

export const YES: Answer = { truth: 'yes', doubts: [] }
export const NO: Answer = { truth: 'no', doubts: [] }

export function perhaps(...doubts: string[]): Answer {
  return { truth: 'perhaps', doubts }
}

/** All must be yes. One no is enough for no. */
export function all(answers: Answer[]): Answer {
  if (answers.some(({ truth }) => truth === 'no'))
    return NO
  const open = answers.filter(({ truth }) => truth === 'perhaps')
  return open.length > 0 ? perhaps(...new Set(open.flatMap(({ doubts }) => doubts))) : YES
}

export function not({ truth, doubts }: Answer): Answer {
  return { truth: truth === 'yes' ? 'no' : truth === 'no' ? 'yes' : truth, doubts }
}

/** One yes is enough. */
export function any(answers: Answer[]): Answer {
  return not(all(answers.map(not)))
}

const CONTEXTS = ['github', 'needs', 'strategy', 'matrix', 'inputs', 'vars', 'env', 'secrets', 'steps', 'job', 'jobs', 'runner']
const FUNCTIONS = ['success', 'failure', 'always', 'cancelled', 'hashFiles'].map(name => ({ name, minArgs: 0, maxArgs: 255 }))

/** Functions whose result depends only on their values. */
const CALCULATED = ['contains', 'startswith', 'endswith', 'format', 'join', 'tojson', 'fromjson', 'case']

/** Values that are the same for every such pull request. */
function valuesAt({ event, action, isDraft }: Moment) {
  return {
    event_name: event,
    event: {
      action,
      pull_request: { draft: isDraft, state: 'open', merged: false, user: { type: 'User' } },
      sender: { type: 'User' },
    },
  }
}

/** Parts of an event that a pull request does not have, so GitHub gives an empty value. */
const EMPTY = /^(?:inputs\.|github\.event\.(?:comment|issue|review|label|inputs|workflow_run|client_payload|schedule|discussion|head_commit)(?:\.|$))/i

/** Names in one group are equal, because the branch is in the same repository. */
const EQUAL = [
  ['github.repository', 'github.event.repository.full_name', 'github.event.pull_request.base.repo.full_name', 'github.event.pull_request.head.repo.full_name'],
  ['github.repository_owner', 'github.event.repository.owner.login', 'github.event.pull_request.base.repo.owner.login', 'github.event.pull_request.head.repo.owner.login'],
  ['github.repository_id', 'github.event.repository.id', 'github.event.pull_request.base.repo.id', 'github.event.pull_request.head.repo.id'],
]
const PEOPLE = ['github.actor', 'github.triggering_actor', 'github.event.sender.login', 'github.event.pull_request.user.login']

function withoutGroup(node: Expr): Expr {
  return node instanceof Grouping ? withoutGroup(node.group) : node
}

function textOf(node: Expr | undefined): string | undefined {
  const inner = node && withoutGroup(node)
  return inner instanceof Literal && inner.literal.kind === data.Kind.String ? inner.literal.coerceString() : undefined
}

/** `github.event.action` for the node that reads it, as the file spells it. */
function pathOf(node: Expr | undefined): string | undefined {
  const inner = node && withoutGroup(node)
  if (inner instanceof ContextAccess)
    return inner.name.lexeme
  if (!(inner instanceof IndexAccess))
    return undefined
  const target = pathOf(inner.expr)
  return target && `${target}.${textOf(inner.index) ?? '*'}`
}

function nameOf(node: FunctionCall): string {
  return node.functionName.lexeme.toLowerCase()
}

/** Every value that a part of a condition reads. A whole object has parts that we do not know. */
function valuesIn(node: Expr, isWhole = true): { path: string, isWhole: boolean }[] {
  const path = pathOf(node)
  if (path)
    return [{ path, isWhole }]
  const inner = withoutGroup(node)
  if (inner instanceof FunctionCall)
    return [...CALCULATED.includes(nameOf(inner)) ? [] : [{ path: `${inner.functionName.lexeme}()`, isWhole }], ...inner.args.flatMap(arg => valuesIn(arg, false))]
  if (inner instanceof Binary)
    return [inner.left, inner.right].flatMap(part => valuesIn(part, isWhole))
  if (inner instanceof Logical)
    return inner.args.flatMap(part => valuesIn(part, isWhole))
  if (inner instanceof Unary)
    return valuesIn(inner.expr, isWhole)
  if (inner instanceof IndexAccess)
    return [inner.expr, inner.index].flatMap(part => valuesIn(part, false))
  // A part that we have never seen is unknown, and not nothing.
  return inner instanceof Literal ? [] : [{ path: 'a part that we cannot read', isWhole: false }]
}

function isKnown({ path, isWhole }: { path: string, isWhole: boolean }, moment: Moment): boolean {
  if (EMPTY.test(path))
    return true
  const [context, ...keys] = path.toLowerCase().split('.')
  const value = context === 'github' ? keys.reduce<unknown>((target, key) => typeof target === 'object' && target !== null ? (target as Record<string, unknown>)[key] : undefined, valuesAt(moment)) : undefined
  return typeof value === 'object' ? isWhole : value !== undefined
}

function isPerson(node: Expr | undefined): boolean {
  return PEOPLE.includes(pathOf(node)?.toLowerCase() ?? '')
}

/** The brackets of `dependabot[bot]` cannot be in the name of a person. */
function isBotName(text: string | undefined): boolean {
  return Boolean(text?.includes('['))
}

/** Comparisons that have one answer for every person and every repository. */
function compareNames(node: Expr): Answer | undefined {
  if (node instanceof Binary && ['==', '!='].includes(node.operator.lexeme)) {
    const [left, right] = [node.left, node.right].map(part => pathOf(part)?.toLowerCase())
    const isEqual = EQUAL.some(names => names.includes(left ?? '') && names.includes(right ?? ''))
    const isOther = (isPerson(node.left) && isBotName(textOf(node.right))) || (isPerson(node.right) && isBotName(textOf(node.left)))
    return isEqual || isOther ? (node.operator.lexeme === '==') === isEqual ? YES : NO : undefined
  }
  if (!(node instanceof FunctionCall) || !['contains', 'startswith', 'endswith'].includes(nameOf(node)))
    return undefined
  const [whole, part] = node.args.map(withoutGroup)
  if (isPerson(whole) && isBotName(textOf(part)))
    return NO
  // `contains(fromJSON('["dependabot[bot]"]'), github.actor)`
  if (nameOf(node) === 'contains' && isPerson(part) && whole instanceof FunctionCall && nameOf(whole) === 'fromjson') {
    const list: unknown = JSON.parse(textOf(whole.args[0]) ?? 'null')
    return Array.isArray(list) && list.every(name => isBotName(String(name))) ? NO : undefined
  }
}

function toData(value: unknown): data.ExpressionData {
  if (typeof value === 'object' && value !== null)
    return new data.Dictionary(...Object.entries(value).map(([key, entry]) => ({ key, value: toData(entry) })))
  return typeof value === 'boolean' ? new data.BooleanData(value) : new data.StringData(String(value))
}

export type StatusAnswers = Record<'success' | 'failure' | 'always' | 'cancelled', Answer>

/** `fromJSON` and `case` end with an error for some values. */
function canFail(node: Expr): boolean {
  const inner = withoutGroup(node)
  if (inner instanceof FunctionCall)
    return ['fromjson', 'case'].includes(nameOf(inner)) || inner.args.some(canFail)
  if (inner instanceof Binary)
    return canFail(inner.left) || canFail(inner.right)
  if (inner instanceof Logical)
    return inner.args.some(canFail)
  return inner instanceof Unary ? canFail(inner.expr) : inner instanceof IndexAccess && canFail(inner.expr)
}

function answer(whole: Expr, moment: Moment, status: StatusAnswers): Answer {
  const node = withoutGroup(whole)
  if (node instanceof Logical) {
    const parts = node.args.map(part => answer(part, moment, status))
    const result = (node.operator.lexeme === '&&' ? all : any)(parts)
    const decides = parts.findIndex(({ truth }) => truth === result.truth)
    // GitHub reads from left to right, and stops with an error before it gets to the part that decides.
    const risk = parts.findIndex((part, index) => part.truth === 'perhaps' && canFail(node.args[index]!))
    return risk !== -1 && risk < decides ? parts[risk]! : result
  }
  if (node instanceof Unary)
    return not(answer(node.expr, moment, status))
  if (node instanceof FunctionCall && Object.hasOwn(status, nameOf(node)))
    return status[nameOf(node) as keyof StatusAnswers]
  const names = compareNames(node)
  if (names)
    return names
  const unknown = valuesIn(node).filter(value => !isKnown(value, moment)).map(({ path }) => `\`${path}\``)
  if (unknown.length > 0)
    return perhaps(...unknown)
  const values = new data.Dictionary({ key: 'github', value: toData(valuesAt(moment)) }, { key: 'inputs', value: new data.Dictionary() })
  // `x && true` is `true` for every value that GitHub counts as true.
  const result = new Evaluator(new Logical(AND_TRUE.operator, [node, AND_TRUE.args[1]!]), values).evaluate()
  return result.coerceString() === 'true' ? YES : NO
}

function parse(expression: string): Expr {
  return new Parser(new Lexer(expression).lex().tokens, CONTEXTS, FUNCTIONS).parse()
}

const AND_TRUE = parse('true && true') as Logical

/** `expression` has passed GitHub's parser, so it is valid. It can still fail when it runs. */
export function answerCondition(expression: string, moment: Moment, status: StatusAnswers): Answer {
  try {
    return answer(parse(expression), moment, status)
  }
  catch {
    // For example `fromJSON('no JSON')`. GitHub fails there too, but only when it gets that far.
    return perhaps('a condition that we cannot calculate')
  }
}
