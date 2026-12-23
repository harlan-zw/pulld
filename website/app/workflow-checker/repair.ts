import type { Pair, Scalar, YAMLMap, YAMLSeq } from 'yaml'
import type { MomentAnswer } from './moments.ts'
import type { ClaudeStep, Workflow } from './workflow.ts'
import { isMap, isScalar, isSeq } from 'yaml'
import { isReview, promptOf, reviewCommand, tracksProgress } from './claude.ts'
import { hasConcurrency } from './concurrency.ts'
import { needsIdToken } from './permissions.ts'
import { allowsInlineComments, cannotPost, hasHardCodedKey, hasTimeout, INLINE_TOOL, oldInputs } from './setup.ts'
import { findClaudeSteps } from './workflow.ts'

/** One small edit of the text that the person pasted. The rest of the file keeps its comments and layout. */
export interface Repair {
  text: string
  note: string
}

export interface RepairContext {
  workflow: Workflow
  claude: ClaudeStep
  moments: MomentAnswer[]
}

const TIMEOUT_MINUTES = 30

type Entry = Pair<Scalar, unknown>

function entryOf(map: unknown, key: string): Entry | undefined {
  return isMap(map) ? (map as YAMLMap<Scalar, unknown>).items.find(({ key: name }) => isScalar(name) && String(name.value) === key) as Entry | undefined : undefined
}

function valueAt(workflow: Workflow, path: (string | number)[]): unknown {
  return path.length ? workflow.document.getIn(path, true) : workflow.document.contents
}

function rangeOf(node: unknown): [start: number, end: number] | undefined {
  const range = (node as { range?: [number, number, number] | null } | undefined)?.range
  return range ? [range[0], range[1]] : undefined
}

function splice(text: string, start: number, end: number, insert: string): string {
  return text.slice(0, start) + insert + text.slice(end)
}

function columnOf(text: string, at: number): number {
  return at - (text.lastIndexOf('\n', at - 1) + 1)
}

/** The start of the line after `at`. A block value already ends there. */
function nextLine(text: string, at: number): number {
  if (text[at - 1] === '\n')
    return at
  const end = text.indexOf('\n', at)
  return end === -1 ? text.length : end + 1
}

/** Adds lines under one entry of a map, with the same indent. */
function addAfter(text: string, entry: Entry, lines: string[]): string | undefined {
  const [keyStart] = rangeOf(entry.key) ?? []
  if (keyStart === undefined)
    return undefined
  const end = rangeOf(entry.value)?.[1] ?? rangeOf(entry.key)![1]
  const indent = ' '.repeat(columnOf(text, keyStart))
  const at = nextLine(text, end)
  const block = lines.map(line => `${indent}${line}\n`).join('')
  return splice(text, at, at, text[at - 1] === '\n' ? block : `\n${block}`)
}

function isFlow(node: unknown): boolean {
  return Boolean((node as { flow?: boolean } | undefined)?.flow)
}

function jobMap({ workflow, claude }: RepairContext): YAMLMap | undefined {
  const job = valueAt(workflow, ['jobs', claude.jobId])
  return isMap(job) && !isFlow(job) ? job : undefined
}

function stepMap({ workflow, claude }: RepairContext): unknown {
  const steps = valueAt(workflow, ['jobs', claude.jobId, 'steps'])
  return isSeq(steps) ? (steps as YAMLSeq).items.filter(isMap)[claude.index] : undefined
}

function removeKey({ workflow }: RepairContext): Repair | undefined {
  return hasHardCodedKey(workflow)
    // eslint-disable-next-line no-template-curly-in-string -- A GitHub Actions expression.
    ? { text: workflow.text.replace(/\bsk-ant-[\w-]{8,}/g, '${{ secrets.ANTHROPIC_API_KEY }}'), note: 'Took the API key out of the file. Delete that key in the Claude Console: it has been seen.' }
    : undefined
}

function renamePrompt(context: RepairContext): Repair | undefined {
  const { workflow, claude } = context
  if (claude.inputs.prompt || !oldInputs(claude).includes('direct_prompt'))
    return undefined
  const range = rangeOf(entryOf(entryOf(stepMap(context), 'with')?.value, 'direct_prompt')?.key)
  return range && { text: splice(workflow.text, ...range, 'prompt'), note: 'Renamed `direct_prompt` to `prompt`, so that Claude reviews without a mention.' }
}

function postComments(context: RepairContext): Repair | undefined {
  const { workflow, claude } = context
  const prompt = promptOf(claude)
  const range = rangeOf(entryOf(entryOf(stepMap(context), 'with')?.value, 'prompt')?.value)
  if (!range || reviewCommand(prompt) !== 'plugin' || tracksProgress(claude) || prompt.includes('--comment'))
    return undefined
  const command = '/code-review:code-review'
  const at = workflow.text.indexOf(command, range[0])
  return at !== -1 && at < range[1]
    ? { text: splice(workflow.text, at + command.length, at + command.length, ' --comment'), note: 'Added `--comment`, so that the review shows up on the pull request.' }
    : undefined
}

function allowInlineComments(context: RepairContext): Repair | undefined {
  const { workflow: { text }, claude } = context
  if (reviewCommand(promptOf(claude)) !== 'plugin' || tracksProgress(claude) || allowsInlineComments(claude))
    return undefined
  const inputs = entryOf(stepMap(context), 'with')?.value
  const note = 'Allowed the tool that posts comments on lines.'
  const current = entryOf(inputs, 'claude_args')
  const range = rangeOf(current?.value)
  if (!current || !range || claude.inputs.claude_args === '') {
    const prompt = entryOf(inputs, 'prompt')
    const added = !current && prompt && addAfter(text, prompt, [`claude_args: '--allowedTools "${INLINE_TOOL}"'`])
    return added ? { text: added, note } : undefined
  }
  const raw = text.slice(...range)
  const flag = /--allowed-?tools[ =]+\\?["']?/i.exec(raw.replace(/^\s*#.*$/gm, line => ' '.repeat(line.length)))
  if (flag) {
    const at = range[0] + flag.index + flag[0].length
    return { text: splice(text, at, at, `${INLINE_TOOL},`), note }
  }
  const isBlock = isScalar(current.value) && (current.value.type === 'BLOCK_LITERAL' || current.value.type === 'BLOCK_FOLDED')
  const first = isBlock ? raw.search(/\n\s*\S/) + 1 + /^\s*/.exec(raw.slice(raw.search(/\n\s*\S/) + 1))![0].length : /^["']/.test(raw) ? 1 : 0
  const separator = isBlock ? `\n${' '.repeat(columnOf(text, range[0] + first))}` : ' '
  return { text: splice(text, range[0] + first, range[0] + first, `--allowedTools ${INLINE_TOOL}${separator}`), note }
}

function startWhenReady({ workflow, moments }: RepairContext): Repair | undefined {
  if (!moments.some(({ id, isGap }) => id === 'ready' && isGap))
    return undefined
  const { text, root } = workflow
  const note = 'Added `ready_for_review`, so that a draft gets its review when it is ready.'
  const event = workflow.events.pull_request ? 'pull_request' : 'pull_request_target'
  const all = '[opened, synchronize, reopened, ready_for_review]'
  const on = entryOf(workflow.document.contents, 'on')
  if (typeof root.on === 'string' || Array.isArray(root.on)) {
    const range = rangeOf(on?.value)
    if (!range || (Array.isArray(root.on) && !isFlow(on!.value)))
      return undefined
    const block = Object.keys(workflow.events).map(name => `\n  ${name}:${name === event ? `\n    types: ${all}` : ''}`).join('')
    return { text: splice(text, ...range, block).replace(/^on: +\n/m, 'on:\n'), note }
  }
  const filter = entryOf(on?.value, event)
  if (!filter)
    return undefined
  const types = entryOf(filter.value, 'types')
  if (!types) {
    if (isMap(filter.value) && !isFlow(filter.value) && filter.value.items.length > 0) {
      const last = filter.value.items.at(-1) as Entry
      const added = addAfter(text, last, [`types: ${all}`])
      return added ? { text: added, note } : undefined
    }
    const keyRange = rangeOf(filter.key)!
    const at = nextLine(text, keyRange[1])
    return isMap(filter.value) ? undefined : { text: splice(text, at, at, `${' '.repeat(columnOf(text, keyRange[0]) + 2)}types: ${all}\n`), note }
  }
  if (isSeq(types.value) && types.value.items.length > 0) {
    const last = rangeOf(types.value.items.at(-1))!
    if (isFlow(types.value))
      return { text: splice(text, last[1], last[1], ', ready_for_review'), note }
    const dash = text.lastIndexOf('-', last[0])
    const at = nextLine(text, last[1])
    return { text: splice(text, at, at, `${' '.repeat(columnOf(text, dash))}- ready_for_review\n`), note }
  }
  const range = rangeOf(types.value)
  return range && isScalar(types.value) ? { text: splice(text, ...range, `[${text.slice(...range)}, ready_for_review]`), note } : undefined
}

function permission(context: RepairContext, scope: string, note: string): Repair | undefined {
  const { workflow: { text, document }, claude } = context
  const job = jobMap(context)
  const entry = entryOf(job, 'permissions') ?? entryOf(document.contents, 'permissions')
  const listens = context.moments.find(({ id }) => id === 'comment')!.outcome === 'runs'
  const access = listens ? 'write' : 'read'
  if (!entry || !isMap(entry.value) || entry.value.items.length === 0) {
    const runsOn = entryOf(job, 'runs-on')
    const scopes = { 'contents': access, 'pull-requests': access, 'issues': access, 'id-token': 'write', [scope]: 'write' }
    const block = ['permissions:', ...Object.entries(scopes).map(([name, value]) => `  ${name}: ${value}`)]
    if (entry?.value && rangeOf(entry.value)) {
      const indent = ' '.repeat(columnOf(text, rangeOf(entry.key)![0]))
      return { text: splice(text, rangeOf(entry.key)![0], rangeOf(entry.value)![1], block.join(`\n${indent}`)), note }
    }
    const added = runsOn && !entry && addAfter(text, runsOn, block)
    return added ? { text: added, note } : undefined
  }
  const current = entryOf(entry.value, scope)
  if (current)
    return { text: splice(text, ...rangeOf(current.value)!, 'write'), note }
  const last = entry.value.items.at(-1) as Entry
  if (isFlow(entry.value)) {
    const at = rangeOf(last.value)![1]
    return { text: splice(text, at, at, `, ${scope}: write`), note }
  }
  const added = claude && addAfter(text, last, [`${scope}: write`])
  return added ? { text: added, note } : undefined
}

function letClaudeLogIn(context: RepairContext): Repair | undefined {
  return needsIdToken(context.workflow, context.claude)
    ? permission(context, 'id-token', 'Added `id-token: write`, so that Claude can log in to GitHub. If other steps in the job need more access, add it here.')
    : undefined
}

function letClaudePost(context: RepairContext): Repair | undefined {
  return cannotPost(context.workflow, context.claude)
    ? permission(context, 'pull-requests', 'Added `pull-requests: write`, so that Claude can post.')
    : undefined
}

function stopOldRuns(context: RepairContext): Repair | undefined {
  const { workflow, claude, moments } = context
  const pushed = moments.find(({ id }) => id === 'pushed')!.outcome
  const runsOn = entryOf(jobMap(context), 'runs-on')
  if (!runsOn || pushed === 'no' || pushed === 'waits' || findClaudeSteps(workflow).some(step => hasConcurrency(workflow, step)) || !isReview(workflow, claude))
    return undefined
  const isOnlyPullRequests = Object.keys(workflow.events).every(event => event === 'pull_request' || event === 'pull_request_target')
  const number = `github.event.pull_request.number${isOnlyPullRequests ? '' : ' || github.run_id'}`
  const text = addAfter(workflow.text, runsOn, [
    'concurrency:',
    `  group: \${{ github.workflow }}-${claude.jobId}-\${{ ${number} }}`,
    '  cancel-in-progress: true',
  ])
  return text ? { text, note: 'A new push now stops the run on the old code.' } : undefined
}

function limitTime(context: RepairContext): Repair | undefined {
  const runsOn = entryOf(jobMap(context), 'runs-on')
  const text = runsOn && !hasTimeout(context.claude) && addAfter(context.workflow.text, runsOn, [`timeout-minutes: ${TIMEOUT_MINUTES}`])
  return text ? { text, note: `Set a limit of ${TIMEOUT_MINUTES} minutes. That number is our choice, so change it if your reviews need longer.` } : undefined
}

export const REPAIRS: ((context: RepairContext) => Repair | undefined)[] = [
  removeKey,
  renamePrompt,
  postComments,
  allowInlineComments,
  startWhenReady,
  letClaudeLogIn,
  letClaudePost,
  stopOldRuns,
  limitTime,
]
