/**
 * Reads GitHub Actions expressions when some values are unknown.
 *
 * Syntax: https://docs.github.com/en/actions/reference/workflows-and-actions/expressions
 * The parts that the docs leave open follow GitHub's own packages, `@actions/expressions` and `@actions/workflow-parser`.
 */

export type Truth = 'yes' | 'no' | 'maybe'

export interface Unknown {
  kind: 'unknown'
  /** Unknown values with one name are the same, such as this repository's name. */
  name?: string
  /** The name of a value that this one can never equal. */
  differsFrom?: string
  /** The value is not empty, such as the number of a pull request. */
  isFilled?: boolean
  equals?: (text: string) => Truth
  contains?: (text: string) => Truth
  /**
   * People write the name of a repository in a condition. With `==`, that is where the file runs.
   * With `!=`, it is another repository, unless the value belongs to the pull request itself.
   */
  isNamedInFile?: 'here' | 'here or elsewhere'
}
export type Known = string | number | boolean | null | Known[] | { [key: string]: Value }
export type Value = Known | Unknown
export type Scope = Record<string, Value>
export type StatusFunctions = Partial<Record<'success' | 'failure' | 'cancelled' | 'always', Truth>>

export const UNKNOWN: Unknown = { kind: 'unknown' }
export const FILLED: Unknown = { kind: 'unknown', isFilled: true }
/** True when the file runs in the repository that it names. */
const ASSUMED: Unknown = { kind: 'unknown', isFilled: true, name: 'assumed' }

export type Node
  = | { type: 'literal', value: Known }
    | { type: 'name', name: string }
    | { type: 'property', target: Node, key: Node | '*' }
    | { type: 'call', name: string, spelling: string, args: Node[] }
    | { type: 'not', value: Node }
    | { type: 'compare', operator: string, left: Node, right: Node }
    | { type: 'and' | 'or', left: Node, right: Node }

type Token = { type: 'op' | 'name', text: string } | { type: 'literal', value: Known }

const TOKEN = /\s*(?:'((?:[^']|'')*)'|([+-]?(?:0x[\da-f]+|0o[0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|infinity)\b|nan\b)|([a-z_][\w-]*)|(&&|\|\||[!=<>]=|[!<>()[\].,*]))/giy

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  TOKEN.lastIndex = 0
  let end = 0
  for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
    end = TOKEN.lastIndex
    const [, text, number, name, op] = match
    if (text !== undefined)
      tokens.push({ type: 'literal', value: text.replaceAll('\'\'', '\'') })
    else if (number !== undefined)
      tokens.push({ type: 'literal', value: Number(number) })
    else if (name && ['true', 'false', 'null'].includes(name))
      tokens.push({ type: 'literal', value: name === 'null' ? null : name === 'true' })
    else if (name)
      tokens.push({ type: 'name', text: name })
    else
      tokens.push({ type: 'op', text: op! })
  }
  if (source.slice(end).trim())
    throw new SyntaxError(`Unexpected text in expression: ${source.slice(end).trim().slice(0, 20)}`)
  return tokens
}

const parsed = new Map<string, Node>()

/** Throws a SyntaxError for text that is not an expression. */
export function parse(source: string): Node {
  const known = parsed.get(source)
  if (known)
    return known
  const tokens = tokenize(source)
  let at = 0
  const isOp = (text: string) => tokens[at]?.type === 'op' && (tokens[at] as { text: string }).text === text
  const take = (text: string) => isOp(text) && Boolean(++at)
  const expect = (text: string) => {
    if (!take(text))
      throw new SyntaxError(`Expected ${text}`)
  }

  function primary(): Node {
    const token = tokens[at++]
    if (!token)
      throw new SyntaxError('Expression ends too early')
    if (token.type === 'literal')
      return token
    if (token.type === 'op') {
      if (token.text !== '(')
        throw new SyntaxError(`Unexpected ${token.text}`)
      const inner = either()
      expect(')')
      return inner
    }
    if (!take('('))
      return { type: 'name', name: token.text }
    const args: Node[] = []
    if (!isOp(')')) {
      do
        args.push(either())
      while (take(','))
    }
    expect(')')
    return { type: 'call', name: token.text.toLowerCase(), spelling: token.text, args }
  }

  function unary(): Node {
    if (take('!'))
      return { type: 'not', value: unary() }
    let node = primary()
    for (;;) {
      if (take('.')) {
        const key = tokens[at++]
        if (key?.type !== 'name' && !(key?.type === 'op' && key.text === '*'))
          throw new SyntaxError('Expected a name after .')
        node = { type: 'property', target: node, key: key.type === 'name' ? { type: 'literal', value: key.text } : '*' }
      }
      else if (take('[')) {
        const key = take('*') ? '*' : either()
        expect(']')
        node = { type: 'property', target: node, key }
      }
      else {
        return node
      }
    }
  }

  function compare(operators: string[], operand: () => Node): Node {
    let left = operand()
    for (let operator = operators.find(take); operator; operator = operators.find(take))
      left = { type: 'compare', operator, left, right: operand() }
    return left
  }

  const equality = () => compare(['==', '!='], () => compare(['<=', '>=', '<', '>'], unary))

  function both(): Node {
    let left = equality()
    while (take('&&'))
      left = { type: 'and', left, right: equality() }
    return left
  }

  function either(): Node {
    let left = both()
    while (take('||'))
      left = { type: 'or', left, right: both() }
    return left
  }

  const node = either()
  if (at < tokens.length)
    throw new SyntaxError('Unexpected text after expression')
  parsed.set(source, node)
  return node
}

export function visit(node: Node, see: (node: Node) => void): void {
  see(node)
  const children: (Node | '*')[] = node.type === 'property'
    ? [node.target, node.key]
    : node.type === 'call'
      ? node.args
      : node.type === 'not'
        ? [node.value]
        : node.type === 'literal' || node.type === 'name' ? [] : [node.left, node.right]
  for (const child of children) {
    if (child !== '*')
      visit(child, see)
  }
}

/** Writes `github.event.pull_request.draft` for the node that reads it. */
export function pathOf(node: Node): string | undefined {
  if (node.type === 'name')
    return node.name
  if (node.type === 'call')
    return `${node.name}()`
  if (node.type !== 'property')
    return undefined
  const target = pathOf(node.target)
  const key = node.key === '*' ? '*' : node.key.type === 'literal' ? String(node.key.value) : undefined
  return target && (key === undefined ? target : `${target}.${key}`)
}

function isUnknown(value: Value | undefined): value is Unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && value.kind === 'unknown'
}

function isTruthy(value: Known): boolean {
  return !(value === false || value === 0 || value === '' || value === null || Number.isNaN(value))
}

export function truth(value: Value): Truth {
  if (isUnknown(value))
    return value.isFilled ? 'yes' : 'maybe'
  return isTruthy(value) ? 'yes' : 'no'
}

function fromTruth(answer: Truth): Value {
  return answer === 'maybe' ? UNKNOWN : answer === 'yes'
}

const OPPOSITE: Record<Truth, Truth> = { yes: 'no', no: 'yes', maybe: 'maybe' }

function toNumber(value: Known): number {
  if (value === null)
    return 0
  if (typeof value === 'boolean')
    return value ? 1 : 0
  if (typeof value === 'number')
    return value
  return typeof value === 'string' ? value.trim() === '' ? 0 : Number(value) : Number.NaN
}

function equalsKnown(left: Known, right: Known): boolean {
  if (typeof left === 'string' && typeof right === 'string')
    return left.toLowerCase() === right.toLowerCase()
  if (left === null || right === null || typeof left !== typeof right)
    return left === right || toNumber(left) === toNumber(right)
  return left === right
}

function equals(left: Value, right: Value): Truth {
  if (!isUnknown(left) && !isUnknown(right))
    return equalsKnown(left, right) ? 'yes' : 'no'
  if (isUnknown(left) && isUnknown(right)) {
    if (left.name && left.name === right.name)
      return 'yes'
    return left.name && right.name && (left.differsFrom === right.name || right.differsFrom === left.name) ? 'no' : 'maybe'
  }
  const [unknown, known] = isUnknown(left) ? [left, right as Known] : [right as Unknown, left as Known]
  if (unknown.isFilled && (known === '' || known === null || known === false))
    return 'no'
  return typeof known === 'string' ? unknown.equals?.(known) ?? 'maybe' : 'maybe'
}

function toText(value: Known): string {
  return value === null ? '' : typeof value === 'object' ? Array.isArray(value) ? 'Array' : 'Object' : String(value)
}

/** The text of a value, or undefined when it is not known. */
export function textOf(value: Value): string | undefined {
  return isUnknown(value) ? undefined : toText(value)
}

function testText(whole: Value, part: Value, test: (whole: string, part: string) => boolean): Truth {
  if (isUnknown(part))
    return 'maybe'
  if (isUnknown(whole))
    return toText(part) === '' ? 'yes' : whole.contains?.(toText(part)) === 'no' ? 'no' : 'maybe'
  return test(toText(whole).toLowerCase(), toText(part).toLowerCase()) ? 'yes' : 'no'
}

function contains(search: Value, item: Value): Truth {
  if (!Array.isArray(search))
    return testText(search, item, (whole, part) => whole.includes(part))
  const answers = search.map(entry => equals(entry, item))
  return answers.includes('yes') ? 'yes' : answers.includes('maybe') ? 'maybe' : 'no'
}

function format(pattern: string, values: Value[]): Value {
  const texts = values.map(textOf)
  let isKnown = true
  const text = pattern.replace(/\{\{|\}\}|\{(\d+)\}/g, (mark, index: string | undefined) => {
    if (index === undefined)
      return mark[0]!
    isKnown &&= texts[Number(index)] !== undefined
    return texts[Number(index)] ?? ''
  })
  // `format('pr-{0}', number)` is not empty, whatever the number is.
  return isKnown ? text : pattern.replace(/\{\d+\}/g, '') ? FILLED : UNKNOWN
}

interface Reading {
  scope: Scope
  status: StatusFunctions
  /** What made the answer uncertain, such as `github.actor`. */
  doubts: string[]
  /** How many repositories one condition names. */
  repositories: number
}

const REPOSITORY_PATH = /^github\.(?:repository|repository_owner|event\.repository\.(?:full_name|owner\.login))$/i

/** The repository names that a condition compares itself with. */
export function repositoriesIn(source: string): { only: string[], except: string[] } {
  const names = { only: [] as string[], except: [] as string[] }
  visit(parse(source), (node) => {
    if (node.type !== 'compare' || (node.operator !== '==' && node.operator !== '!='))
      return
    const [path, literal] = node.right.type === 'literal' ? [node.left, node.right] : [node.right, node.left]
    if (literal.type === 'literal' && typeof literal.value === 'string' && REPOSITORY_PATH.test(pathOf(path) ?? ''))
      names[node.operator === '==' ? 'only' : 'except'].push(literal.value)
  })
  return names
}

function compareValues(node: Extract<Node, { type: 'compare' }>, reading: Reading): Value {
  const [left, right] = [valueOf(node.left, reading), valueOf(node.right, reading)]
  if (node.operator === '==' || node.operator === '!=') {
    const [unknown, other] = isUnknown(left) ? [left, right] : [right, left]
    const isNamed = isUnknown(unknown) && unknown.isNamedInFile && typeof other === 'string' && other !== '' && unknown.equals?.(other) !== 'no'
    if (isNamed && reading.repositories < 2)
      return node.operator === '==' || unknown.isNamedInFile === 'here or elsewhere' ? ASSUMED : false
    const answer = equals(left, right)
    return fromTruth(node.operator === '==' ? answer : OPPOSITE[answer])
  }
  if (isUnknown(left) || isUnknown(right))
    return UNKNOWN
  const [a, b] = typeof left === 'string' && typeof right === 'string' ? [left.toLowerCase(), right.toLowerCase()] : [toNumber(left), toNumber(right)]
  return node.operator === '<' ? a < b : node.operator === '>' ? a > b : node.operator === '<=' ? a <= b : a >= b
}

function callFunction(node: Extract<Node, { type: 'call' }>, reading: Reading): Value {
  const { name } = node
  if (name === 'success' || name === 'failure' || name === 'cancelled' || name === 'always')
    return fromTruth(reading.status[name] ?? (name === 'cancelled' ? 'no' : name === 'failure' ? 'maybe' : 'yes'))
  const args = node.args.map(arg => valueOf(arg, reading))
  const [first = UNKNOWN, second = UNKNOWN] = args
  switch (name) {
    case 'contains':
      return fromTruth(contains(first, second))
    case 'startswith':
      return fromTruth(testText(first, second, (whole, part) => whole.startsWith(part)))
    case 'endswith':
      return fromTruth(testText(first, second, (whole, part) => whole.endsWith(part)))
    case 'format':
      return typeof first === 'string' ? format(first, args.slice(1)) : UNKNOWN
    case 'join': {
      const texts = Array.isArray(first) ? first.map(textOf) : [textOf(first)]
      return texts.includes(undefined) ? UNKNOWN : texts.join(args[1] === undefined ? ',' : textOf(args[1]) ?? ',')
    }
    case 'tojson':
      return isUnknown(first) || typeof first === 'object' ? FILLED : JSON.stringify(first)
    case 'fromjson':
      return typeof first === 'string' ? readable(() => JSON.parse(first) as Known, UNKNOWN) : UNKNOWN
    case 'case': {
      for (let index = 0; index + 1 < args.length; index += 2) {
        const answer = truth(args[index]!)
        if (answer !== 'no')
          return answer === 'yes' ? args[index + 1]! : UNKNOWN
      }
      return args.at(-1)!
    }
    default:
      return UNKNOWN
  }
}

function readProperty(node: Extract<Node, { type: 'property' }>, reading: Reading): Value {
  const target = valueOf(node.target, reading)
  if (isUnknown(target))
    return target.isFilled ? FILLED : UNKNOWN
  if (typeof target !== 'object' || target === null)
    return node.key === '*' ? [] : null
  if (node.key === '*')
    return UNKNOWN
  const key = valueOf(node.key, reading)
  if (isUnknown(key))
    return UNKNOWN
  if (Array.isArray(target))
    return target[toNumber(key)] ?? null
  const name = Object.keys(target).find(entry => entry.toLowerCase() === toText(key).toLowerCase())
  // A field that the scope does not list stays unknown.
  return name === undefined ? UNKNOWN : target[name]!
}

function valueOf(node: Node, reading: Reading): Value {
  switch (node.type) {
    case 'literal':
      return node.value
    case 'name':
      return reading.scope[node.name.toLowerCase()] ?? (node.name.toLowerCase() in reading.scope ? null : UNKNOWN)
    case 'property':
      return readProperty(node, reading)
    case 'call':
      return callFunction(node, reading)
    case 'compare':
      return compareValues(node, reading)
    case 'not': {
      // `!failure()` is the normal case: nothing went wrong.
      if (node.value.type === 'call' && node.value.name === 'failure' && !reading.status.failure)
        return true
      const value = valueOf(node.value, reading)
      if (value === ASSUMED) {
        reading.doubts.push('github.repository')
        return UNKNOWN
      }
      return fromTruth(OPPOSITE[truth(value)])
    }
    default: {
      const stop: Truth = node.type === 'and' ? 'no' : 'yes'
      const before = reading.doubts.length
      const left = valueOf(node.left, reading)
      const first = truth(left)
      noteDoubt(node.left, first, reading)
      if (first === stop)
        return left
      const right = valueOf(node.right, reading)
      const second = truth(right)
      noteDoubt(node.right, second, reading)
      if (first !== 'maybe')
        return right
      if (second !== stop)
        return UNKNOWN
      reading.doubts.length = before
      return stop === 'yes'
    }
  }
}

/** Records the unknown parts of a comparison or a call. `and` and `or` have already done so for their own parts. */
function noteDoubt(node: Node, answer: Truth, reading: Reading): void {
  if (answer !== 'maybe' || node.type === 'and' || node.type === 'or')
    return
  if (node.type === 'not')
    return noteDoubt(node.value, answer, reading)
  const seen: string[] = []
  visit(node, (part) => {
    const path = pathOf(part)
    if (path && !seen.some(longer => longer.startsWith(path)) && isUnknown(valueOf(part, { ...reading, doubts: [] })))
      seen.push(path)
  })
  reading.doubts.push(...seen.filter(path => !/^(?:contains|startswith|endswith|format|join|tojson|fromjson|case)\(\)/.test(path)))
}

export function evaluate(source: string, scope: Scope, status: StatusFunctions = {}, doubts: string[] = []): Value {
  const node = parse(source)
  const { only } = repositoriesIn(source)
  const reading: Reading = { scope, status, doubts, repositories: new Set(only.map(name => name.toLowerCase())).size }
  const before = doubts.length
  const value = valueOf(node, reading)
  const answer = truth(value)
  noteDoubt(node, answer, reading)
  if (answer !== 'maybe')
    doubts.length = before
  return value
}

/** Runs a reader on text that a person wrote. When the text has a mistake, the answer is `otherwise`. */
export function readable<T, U>(read: () => T, otherwise: U): T | U {
  try {
    return read()
  }
  catch (error) {
    // Other errors are ours.
    if (error instanceof SyntaxError)
      return otherwise
    throw error
  }
}

export type Segment = { type: 'text', text: string } | { type: 'expression', source: string }

/** Splits text at each `${{ }}`. A `}}` inside quotes does not end an expression. */
export function segmentsOf(text: string): Segment[] {
  const segments: Segment[] = []
  let at = 0
  while (at < text.length) {
    const start = text.indexOf('${{', at)
    if (start === -1)
      break
    if (start > at)
      segments.push({ type: 'text', text: text.slice(at, start) })
    let end = start + 3
    let isQuoted = false
    while (end < text.length && (isQuoted || text.slice(end, end + 2) !== '}}')) {
      if (text[end] === '\'')
        isQuoted = !isQuoted
      end++
    }
    if (end >= text.length)
      throw new SyntaxError('An expression has no end')
    segments.push({ type: 'expression', source: text.slice(start + 3, end) })
    at = end + 2
  }
  if (at < text.length)
    segments.push({ type: 'text', text: text.slice(at) })
  return segments
}

/** The text around the expressions, for rules that look for words. */
export function plainText(text: string): string {
  return readable(() => segmentsOf(text), []).map(segment => segment.type === 'text' ? segment.text : '').join('').trim()
}

/** Fills in every expression. The answer is unknown when one of them is. */
export function fillIn(text: string, scope: Scope): Value {
  const segments = segmentsOf(text)
  const [first] = segments
  if (segments.length === 1 && first?.type === 'expression')
    return evaluate(first.source, scope)
  const parts = segments.map(segment => segment.type === 'text' ? segment.text : textOf(evaluate(segment.source, scope)))
  return parts.includes(undefined) ? segments.some(segment => segment.type === 'text' && segment.text.trim()) ? FILLED : UNKNOWN : parts.join('')
}

export const OUTSIDE_TEXT = 'text outside an expression'
/** YAML reads `if: !x` as a label with no value, so the condition is lost. */
export const LOST_CONDITION = 'an if line that starts with !'

/** An `if:` value may leave out the `${{ }}` marks. */
export function evaluateCondition(source: string, scope: Scope, status: StatusFunctions = {}, doubts: string[] = []): Truth {
  if (!source.trim())
    return status.success ?? 'yes'
  const segments = segmentsOf(source)
  if (!segments.some(({ type }) => type === 'expression'))
    return truth(evaluate(source, scope, status, doubts))
  if (segments.length === 1)
    return truth(evaluate((segments[0] as { source: string }).source, scope, status, doubts))
  // GitHub turns text around an expression into one long text, and a text is always true.
  doubts.push(OUTSIDE_TEXT)
  return 'maybe'
}
