import type { Pair, Scalar, YAMLMap, YAMLSeq } from 'yaml'
import type { StepReading } from './check.ts'
import type { Workflow } from './workflow.ts'
import { isMap, isScalar, isSeq } from 'yaml'
import { allowsLineComments, LINE_TOOL, readPlugin } from './action.ts'
import { all } from './conditions.ts'
import { filterOf } from './starts.ts'

/** One small edit of the text that the person pasted. The rest of the file keeps its comments and layout. */
export interface Repair {
  text: string
  note: string
}

type Entry = Pair<Scalar, unknown>

function entryOf(map: unknown, key: string): Entry | undefined {
  return isMap(map) ? (map as YAMLMap<Scalar, unknown>).items.find(({ key: name }) => isScalar(name) && String(name.value) === key) as Entry | undefined : undefined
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
function addAfter(text: string, entry: Entry, lines: string[]): string {
  const [start, keyEnd] = rangeOf(entry.key)!
  const at = nextLine(text, rangeOf(entry.value)?.[1] ?? keyEnd)
  const block = lines.map(line => `${' '.repeat(columnOf(text, start))}${line}\n`).join('')
  return splice(text, at, at, text[at - 1] === '\n' ? block : `\n${block}`)
}

function isFlow(node: unknown): boolean {
  return Boolean((node as { flow?: boolean } | undefined)?.flow)
}

function settingsOf({ document }: Workflow, { claude }: StepReading): unknown {
  return document.getIn(['jobs', claude.jobId, 'steps', claude.index, 'with'], true)
}

function postReview(workflow: Workflow, reading: StepReading): Repair | undefined {
  const plugin = readPlugin(reading.claude)
  const range = rangeOf(entryOf(settingsOf(workflow, reading), 'prompt')?.value)
  if (!plugin?.isAlone || plugin.posts || !range)
    return undefined
  const command = '/code-review:code-review'
  const at = workflow.text.indexOf(command, range[0]) + command.length
  return { text: splice(workflow.text, at, at, ' --comment'), note: 'Added `--comment`, so that the review shows up on the pull request.' }
}

function allowLineComments({ text, ...workflow }: Workflow, reading: StepReading): Repair | undefined {
  const { claude } = reading
  if (!readPlugin(claude)?.isAlone || allowsLineComments(claude) !== 'no')
    return undefined
  const settings = settingsOf({ text, ...workflow }, reading)
  const note = 'Allowed the tool that posts comments on lines.'
  const args = entryOf(settings, 'claude_args')
  const prompt = entryOf(settings, 'prompt')
  if (!args)
    return prompt && !isFlow(settings) ? { text: addAfter(text, prompt, [`claude_args: '--allowedTools "${LINE_TOOL}"'`]), note } : undefined
  const [start, end] = rangeOf(args.value)!
  const flag = /--allowed-?[tT]ools[ =]+\\?["']?/.exec(text.slice(start, end).replace(/^\s*#.*$/gm, line => ' '.repeat(line.length)))
  if (!flag)
    return undefined
  const at = start + flag.index + flag[0].length
  return { text: splice(text, at, at, `${LINE_TOOL},`), note }
}

/** Only when a draft is skipped and nothing else gives it a run. */
function startWhenReady(workflow: Workflow, { inside, opened, draftOpened, draftPushed, ready }: StepReading): Repair | undefined {
  const { text, document } = workflow
  const event = ['pull_request', 'pull_request_target'].find(name => filterOf(workflow, name))!
  const isLeftOut = opened.truth === 'yes' && all([draftOpened, draftPushed]).truth === 'no' && draftOpened.reason?.source === 'conditions'
  if (inside.truth !== 'yes' || !isLeftOut || ready.truth !== 'no' || ready.reason?.source !== 'pullRequest')
    return undefined
  const note = 'Added `ready_for_review`, so that a draft gets its review when it is ready.'
  const all4 = '[opened, synchronize, reopened, ready_for_review]'
  const on = entryOf(document.contents, 'on')!
  const range = rangeOf(on.value)!
  if (isScalar(on.value))
    return { text: splice(text, ...range, `\n  ${event}:\n    types: ${all4}`).replace(/^(["']?on["']?:) +\n/m, '$1\n'), note }
  const filter = entryOf(on.value, event)
  if (!filter)
    return undefined
  const types = entryOf(filter.value, 'types')
  if (types && isSeq(types.value) && types.value.items.length > 0) {
    const last = rangeOf((types.value as YAMLSeq).items.at(-1))!
    if (isFlow(types.value))
      return { text: splice(text, last[1], last[1], ', ready_for_review'), note }
    const at = nextLine(text, last[1])
    return { text: splice(text, at, at, `${' '.repeat(columnOf(text, text.lastIndexOf('-', last[0])))}- ready_for_review\n`), note }
  }
  if (types || isFlow(on.value) || isFlow(filter.value))
    return undefined
  if (isMap(filter.value) && filter.value.items.length > 0)
    return { text: addAfter(text, filter.value.items.at(-1) as Entry, [`types: ${all4}`]), note }
  const [start, end] = rangeOf(filter.key)!
  const at = nextLine(text, end)
  return { text: splice(text, at, at, `${' '.repeat(columnOf(text, start) + 2)}types: ${all4}\n`), note }
}

function letClaudeLogIn({ text, document }: Workflow, { claude, inside }: StepReading): Repair | undefined {
  if (inside.fault !== 'github login')
    return undefined
  const note = 'Added `id-token: write`, so that Claude can log in to GitHub.'
  const job = document.getIn(['jobs', claude.jobId], true)
  const entry = entryOf(job, 'permissions') ?? entryOf(document.contents, 'permissions')
  if (!entry) {
    const runsOn = entryOf(job, 'runs-on')
    // Without this block, the job has the usual rights of the repository. With it, only what it lists.
    return runsOn && !isFlow(job) ? { text: addAfter(text, runsOn, ['permissions:', '  contents: read', '  pull-requests: read', '  issues: read', '  id-token: write']), note: `${note} The other steps of this job can now only read. If one of them writes, add that right here.` } : undefined
  }
  if (!isMap(entry.value) || entry.value.items.length === 0)
    return undefined
  const current = entryOf(entry.value, 'id-token')
  if (current)
    return { text: splice(text, ...rangeOf(current.value)!, 'write'), note }
  const last = entry.value.items.at(-1) as Entry
  const at = rangeOf(last.value)![1]
  return { text: isFlow(entry.value) ? splice(text, at, at, ', id-token: write') : addAfter(text, last, ['id-token: write']), note }
}

export const REPAIRS = [postReview, allowLineComments, startWhenReady, letClaudeLogIn]
