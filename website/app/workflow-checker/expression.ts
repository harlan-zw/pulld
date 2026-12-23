/**
 * Reads GitHub Actions expressions when some values are unknown.
 *
 * A value is the list of things it could be, or `null` when it could be anything.
 * So `github.actor != 'dependabot[bot]'` is true for a person, without a name for that person.
 * Syntax: https://docs.github.com/en/actions/reference/workflows-and-actions/expressions
 */

export interface Unknown {
  kind: 'unknown'
  /** Unknown values with one name are the same, such as this repository's name. With two names, they differ. */
  name?: string
  /** Strings that this value cannot be. */
  not?: (text: string) => boolean
  /** Strings that this value is, such as the repository name that a file compares itself with. */
  is?: (text: string) => boolean
  /** The value is not empty, such as a secret that the file expects. */
  isFilled?: boolean
}
export type Known = string | number | boolean | null | Known[] | { [key: string]: Value }
export type Value = Known | Unknown | { kind: 'either', values: Known[] }

export type Truth = 'yes' | 'no' | 'maybe'
export type Scope = Record<string, Value>
export type StatusFunctions = Partial<Record<'success' | 'failure' | 'cancelled' | 'always', Truth>>

export const UNKNOWN: Unknown = { kind: 'unknown' }

export function either(...values: Known[]): Value {
  return { kind: 'either', values }
}

function isUnknown(value: Value): value is Unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && value.kind === 'unknown'
}

function options(value: Value): Known[] | undefined {
  if (isUnknown(value))
    return undefined
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && value.kind === 'either')
    return (value as { values: Known[] }).values
  return [value as Known]
}

function truthyKnown(value: Known): boolean {
  return !(value === false || value === 0 || value === '' || value === null || Number.isNaN(value))
}

export function truth(value: Value): Truth {
  if (isUnknown(value) && value.isFilled)
    return 'yes'
  const all = options(value)
  if (!all)
    return 'maybe'
  const answers = new Set(all.map(truthyKnown))
  return answers.size > 1 ? 'maybe' : answers.has(true) ? 'yes' : 'no'
}

function fromTruth(answer: Truth): Value {
  return answer === 'maybe' ? either(true, false) : answer === 'yes'
}

function merge(answers: boolean[]): Truth {
  return answers.every(Boolean) ? 'yes' : answers.some(Boolean) ? 'maybe' : 'no'
}

function toNumber(value: Known): number {
  if (value === null)
    return 0
  if (typeof value === 'boolean')
    return value ? 1 : 0
  if (typeof value === 'number')
    return value
  if (typeof value === 'string')
    return value.trim() === '' ? 0 : Number(value)
  return Number.NaN
}

function looseEqual(left: Known, right: Known): boolean {
  if (typeof left === 'string' && typeof right === 'string')
    return left.toLowerCase() === right.toLowerCase()
  if (typeof left === typeof right && (left === null || typeof left !== 'object'))
    return left === right
  if (typeof left === 'object' && left !== null)
    return left === right
  return toNumber(left) === toNumber(right)
}

function equals(left: Value, right: Value): Truth {
  if (isUnknown(left) && isUnknown(right))
    return left.name && right.name ? left.name === right.name ? 'yes' : 'no' : 'maybe'
  const unknown = isUnknown(left) ? left : isUnknown(right) ? right : undefined
  if (unknown) {
    const known = options(isUnknown(left) ? right : left)!
    const isNever = (item: Known) => (unknown.isFilled && (item === '' || item === null)) || (typeof item === 'string' && unknown.not?.(item))
    const isAlways = (item: Known) => typeof item === 'string' && unknown.is?.(item)
    return known.every(isAlways) ? 'yes' : known.every(isNever) ? 'no' : 'maybe'
  }
  return merge(options(left)!.flatMap(a => options(right)!.map(b => looseEqual(a, b))))
}

function compare(left: Value, right: Value, test: (a: number, b: number) => boolean): Truth {
  const [a, b] = [options(left), options(right)]
  return a && b ? merge(a.flatMap(x => b.map(y => test(toNumber(x), toNumber(y))))) : 'maybe'
}

function textTest(whole: Value, part: Value, test: (whole: string, part: string) => boolean): Truth {
  const [a, b] = [options(whole), options(part)]
  if (!b || (!a && !(isUnknown(whole) && whole.not)))
    return 'maybe'
  if (!a)
    return b.every(item => typeof item === 'string' && (whole as Unknown).not!(item)) ? 'no' : 'maybe'
  return merge(a.flatMap(x => b.map(y => test(asText(x).toLowerCase(), asText(y).toLowerCase()))))
}

function contains(search: Value, item: Value): Truth {
  const lists = options(search)
  if (lists?.length === 1 && Array.isArray(lists[0])) {
    const answers = (lists[0] as Value[]).map(entry => equals(entry, item))
    if (answers.includes('yes'))
      return 'yes'
    const items = options(item)
    // Every value the item could be is in the list, even though no single entry matches them all.
    if (items && items.every(one => (lists[0] as Known[]).some(entry => looseEqual(entry, one))))
      return 'yes'
    return answers.includes('maybe') ? 'maybe' : 'no'
  }
  return textTest(search, item, (whole, part) => whole.includes(part))
}

function asText(value: Known): string {
  return value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

type Token = { type: 'op' | 'name', text: string } | { type: 'literal', value: Known }

const TOKEN = /\s*(?:'((?:[^']|'')*)'|(0x[\da-f]+|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|([a-z_][\w-]*)|(&&|\|\||[!=<>]=|[!<>()[\].,*]))/giy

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

function property(target: Value, key: Value): Value {
  if (isUnknown(target))
    return target.isFilled ? { kind: 'unknown', isFilled: true } : UNKNOWN
  const names = options(key)
  const holders = options(target)
  if (!holders || names?.length !== 1 || holders.length !== 1)
    return UNKNOWN
  const [holder, name] = [holders[0]!, asText(names[0]!)]
  if (Array.isArray(holder))
    return name === '*' ? UNKNOWN : holder[Number(name)] ?? null
  if (typeof holder !== 'object' || holder === null)
    return null
  const found = Object.keys(holder).find(entry => entry.toLowerCase() === name.toLowerCase())
  // A field that the scope does not list stays unknown.
  return found ? holder[found]! : UNKNOWN
}

function call(name: string, args: Value[], status: StatusFunctions): Value {
  const lower = name.toLowerCase()
  if (lower === 'success' || lower === 'failure' || lower === 'cancelled' || lower === 'always')
    return fromTruth(status[lower] ?? (lower === 'failure' || lower === 'cancelled' ? 'no' : 'yes'))
  const [first = UNKNOWN, second = UNKNOWN] = args
  if (lower === 'contains')
    return fromTruth(contains(first, second))
  if (lower === 'startswith')
    return fromTruth(textTest(first, second, (whole, part) => whole.startsWith(part)))
  if (lower === 'endswith')
    return fromTruth(textTest(first, second, (whole, part) => whole.endsWith(part)))
  if (lower === 'fromjson') {
    const text = options(first)
    return text?.length === 1 && typeof text[0] === 'string' ? readable(() => JSON.parse(text[0] as string) as Known, UNKNOWN) : UNKNOWN
  }
  return UNKNOWN
}

export function evaluate(source: string, scope: Scope, status: StatusFunctions = {}): Value {
  const tokens = tokenize(source)
  let at = 0
  const isOp = (text: string) => tokens[at]?.type === 'op' && (tokens[at] as { text: string }).text === text
  const take = (text: string) => isOp(text) && Boolean(++at)
  const expect = (text: string) => {
    if (!take(text))
      throw new SyntaxError(`Expected ${text}`)
  }

  function primary(): Value {
    const token = tokens[at++]
    if (!token)
      throw new SyntaxError('Expression ends too early')
    if (token.type === 'literal')
      return token.value
    if (token.type === 'op') {
      if (token.text === '!') {
        const answer = truth(postfix())
        return fromTruth(answer === 'yes' ? 'no' : answer === 'no' ? 'yes' : 'maybe')
      }
      if (token.text !== '(')
        throw new SyntaxError(`Unexpected ${token.text}`)
      const inner = or()
      expect(')')
      return inner
    }
    if (!take('('))
      return property(scope as Known, token.text)
    const args: Value[] = []
    while (!isOp(')')) {
      args.push(or())
      if (!take(','))
        break
    }
    expect(')')
    return call(token.text, args, status)
  }

  function postfix(): Value {
    let value = primary()
    for (;;) {
      if (take('.')) {
        const key = tokens[at++]
        value = property(value, key?.type === 'name' ? key.text : '*')
      }
      else if (take('[')) {
        value = property(value, or())
        expect(']')
      }
      else {
        return value
      }
    }
  }

  function comparison(): Value {
    let left = postfix()
    for (;;) {
      if (take('==')) {
        left = fromTruth(equals(left, postfix()))
      }
      else if (take('!=')) {
        const same = equals(left, postfix())
        left = fromTruth(same === 'yes' ? 'no' : same === 'no' ? 'yes' : 'maybe')
      }
      else if (take('<=')) {
        left = fromTruth(compare(left, postfix(), (a, b) => a <= b))
      }
      else if (take('>=')) {
        left = fromTruth(compare(left, postfix(), (a, b) => a >= b))
      }
      else if (take('<')) {
        left = fromTruth(compare(left, postfix(), (a, b) => a < b))
      }
      else if (take('>')) {
        left = fromTruth(compare(left, postfix(), (a, b) => a > b))
      }
      else {
        return left
      }
    }
  }

  function and(): Value {
    let left = comparison()
    while (take('&&')) {
      const right = comparison()
      const answer = truth(left)
      if (answer === 'yes')
        left = right
      else if (answer === 'maybe')
        left = truth(right) === 'no' ? false : UNKNOWN
    }
    return left
  }

  function or(): Value {
    let left = and()
    while (take('||')) {
      const right = and()
      const answer = truth(left)
      if (answer === 'no')
        left = right
      else if (answer === 'maybe')
        left = truth(right) === 'yes' ? true : UNKNOWN
    }
    return left
  }

  const value = or()
  if (at < tokens.length)
    throw new SyntaxError('Unexpected text after expression')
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

const WHOLE = /^\s*\$\{\{([\s\S]*?)\}\}\s*$/

/** An `if:` value may leave out the `${{ }}` marks. */
export function evaluateCondition(source: string, scope: Scope, status: StatusFunctions = {}): Truth {
  const whole = WHOLE.exec(source)
  if (!whole && source.includes('${{'))
    return 'maybe'
  return truth(evaluate(whole ? whole[1]! : source, scope, status))
}

/** The text that an expression gives, when there is only one answer. */
export function textOf(value: Value): string | undefined {
  const all = options(value)
  return all?.length === 1 ? asText(all[0]!) : undefined
}

/** Fills in each `${{ }}` part of a `with:` value and tells whether the text can be empty. */
export function isFilledIn(source: string, scope: Scope): Truth {
  let answer: Truth = source.replace(/\$\{\{[\s\S]*?\}\}/g, '').trim() ? 'yes' : 'no'
  for (const [, inner] of source.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const part = truth(evaluate(inner!, scope))
    answer = answer === 'yes' || part === 'yes' ? 'yes' : part === 'maybe' ? 'maybe' : answer
  }
  return answer
}
