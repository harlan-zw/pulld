import type { ReviewFindingProposal } from '../protocol.ts'
import type { TaskFailure } from '../types.ts'
import { parseJsonSafely } from '../proposal-payload.ts'
import { redactSecrets } from '../scrubber.ts'
import { isPlainObject } from '../types.ts'

const PATCH_NAME = '.pulld-diff.patch'

/**
 * Starts Claude Code's own `/code-review`. The command normally reads the diff with git, which needs a
 * shell. A shell could read the person's login, so it gets the patch as a file instead.
 * This text is fixed. Never add text from a repository or a pull request to it.
 */
export const CODE_REVIEW_COMMAND = `/code-review medium ${PATCH_NAME}

That file holds the whole diff under review. Read it with the Read tool. The other files here are the repository after the change. There is no git and no shell here, and you need neither. Give each line number as it is in the source file, not as a row of the patch.

End with the JSON list alone. Write other words only when you could not read or check a part of the change, and then name that part in one sentence before the list.`

const MAX_TITLE_CHARS = 200
// The command gives no confidence. These fixed values only decide what blocks and what is a note.
const KINDS = {
  important: { severity: 'high', confidence: 80 },
  nit: { severity: 'medium', confidence: 60 },
  pre_existing: { severity: 'medium', confidence: 60, scope: 'existing' },
} as const satisfies Record<string, Pick<ReviewFindingProposal, 'severity' | 'confidence' | 'scope'>>

const STILL_CHECKING = 'while Claude was still checking these problems, so some may be wrong and others may be missing.'
const SECOND_LOOK = 'during Claude\'s second look, so other problems may be missing.'

/** The reason of a review that ended before Claude finished it. */
export function describeEarlyEnd(cause: string, isSecondLook = false): string {
  return `${cause} ${isSecondLook ? SECOND_LOOK : STILL_CHECKING}`
}

export function isEarlyEnd(reason: string): boolean {
  return reason.includes(STILL_CHECKING) || reason.includes(SECOND_LOOK)
}

/**
 * Claude Code can have an error after its reviewer ended well. It then prints the error in place of the result.
 * The words of the reviewer can look the same, so this counts only after a reply that is a list and nothing else.
 */
export function readMainError(printed: string, { lastReply }: ReviewTranscript): string | undefined {
  const isError = /^(?:API Error\b|Failed to authenticate|You've (?:hit|reached) your|Prompt is too long|Claude Code can't use)/.test(printed.trim())
  return isError && lastReply !== undefined && readKnownReply(lastReply) ? printed.trim() : undefined
}

export const leftOutSmaller = (text: string): boolean => text.includes(LEFT_OUT.printed)

/** Names what ended a review. A person can post this, so it never repeats the notice, which can hold their time zone. */
export function nameEarlyEnd(notice: string | undefined, kind: TaskFailure['_tag'] | undefined): string {
  if (kind === 'Capacity')
    return 'A usage limit was reached'
  if (kind === 'Authorization')
    return 'The Claude login ended'
  if (notice === undefined)
    return 'The review stopped'
  const code = /API Error: (\d{3})\b/.exec(notice)?.[1]
  return /prompt is too long/i.test(notice)
    ? 'The change was too long for Claude'
    : /output token maximum/.test(notice)
      ? 'The answer of Claude was cut off'
      : kind === 'ContentPolicy' || /safeguards flagged/.test(notice)
        ? 'Claude refused to go on'
        : /can't use your Claude subscription/.test(notice)
          ? 'Claude did not accept the plan'
          : code ? `Claude had error ${code}` : 'Claude had an error'
}

// What Claude Code prints for an empty list: 2.1.311 the first line, 2.1.352 and later the second. 2.1.292 prints the list.
const CLEAN_LINES = ['No findings.', 'Code review found no issues.']
// 2.1.352 and later take a second look at the change. When that fails, they repeat the first list under this line.
const SECOND_LOOK_FAILED = 'Second look didn\'t finish.'
// 2.1.352 and later remove small and older problems on some models, and then end with these words.
const LEFT_OUT = { reply: 'No important findings. Tell the user in those words.', printed: 'No important findings.' }
export const LEFT_OUT_SENTENCE = 'No important problems. Claude left out smaller ones.'

/** Listed, but below the level that blocks. */
const UNCHECKED_CONFIDENCE = 60

function readFinding(item: unknown, workspaceDir: string): ReviewFindingProposal | undefined {
  if (!isPlainObject(item) || typeof item.summary !== 'string' || !item.summary.trim())
    return undefined
  const isSecurityNit = item.severity === 'nit' && item.category === 'security'
  const kind = isSecurityNit ? KINDS.important : KINDS[item.severity as keyof typeof KINDS]
  if (!kind)
    return undefined
  // Every cut comes after this.
  const [problem = '', fix = ''] = redactSecrets(item.summary).trim().split(/\s*\bFix:\s*/, 2)
  const sentence = /^.+?[.!?](?=\s+["'`(A-Z]|$)/s.exec(problem)?.[0] ?? problem
  const isLong = sentence.length > MAX_TITLE_CHARS
  const title = isLong ? `${sentence.slice(0, MAX_TITLE_CHARS - 1).replace(/\s+\S*$/, '')}…` : sentence
  const trigger = typeof item.failure_scenario === 'string' ? item.failure_scenario.trim() : ''
  const path = typeof item.file === 'string' ? item.file.trim().replace(`${workspaceDir}/`, '').replace(/^\.\//, '') : ''
  return {
    ...kind,
    summary: title,
    proof: [isLong ? problem : problem.slice(sentence.length).trim(), trigger].filter(Boolean).join(' ') || title,
    ...(fix ? { fix } : {}),
    ...(path ? { path } : {}),
    ...(typeof item.line === 'number' && Number.isSafeInteger(item.line) && item.line > 0 ? { line: item.line } : {}),
  }
}

const LIST = /```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```/gi
function parseList(text: string): unknown[] | undefined {
  const items = parseJsonSafely(text)
  return Array.isArray(items) ? items : undefined
}

export interface ReviewTranscript {
  /** Reads one message about the review. Claude Code sends the messages of its reviewer with a parent id. */
  take: (message: Record<string, unknown>) => void
  /** Everything that the reviewer wrote, oldest first. */
  readonly texts: readonly string[]
  /** The last message, only when it is a plain answer. A look at the code, a thought or anything new is not one. */
  readonly lastReply: string | undefined
  /** What Claude Code said about a limit, an ended login or an error, unless the reviewer went on after it. */
  readonly notice: string | undefined
  /** Set when the second look failed. Holds the first list, which Claude then keeps as it is. */
  readonly firstList: string | undefined
  /** The reviewer opened the patch and got its lines. Without that it cannot know what changed. */
  readonly hasReadPatch: boolean
}

/** Claude Code starts like this when a conversation got too long, and puts a summary in its place. */
const SUMMARY_START = 'This session is being continued from a previous conversation'

/** Keeps what Claude Code printed to the model each time that it opened the patch. Claude Code writes these events, not the model. */
export function createPatchReads() {
  const looks = new Set<unknown>()
  let texts: string[] = []
  let hasReadPatch = false
  return {
    /** The model still has these texts. A summary holds no line of the patch, so it forgets the ones before it. */
    get texts(): readonly string[] { return texts },
    get hasReadPatch() { return hasReadPatch },
    take({ type, message }: Record<string, unknown>): void {
      if (!isPlainObject(message) || !Array.isArray(message.content))
        return
      for (const block of message.content.filter(isPlainObject)) {
        if (type === 'assistant' && block.type === 'tool_use' && block.name === 'Read' && isPlainObject(block.input) && typeof block.input.file_path === 'string' && block.input.file_path.split('/').at(-1) === PATCH_NAME)
          looks.add(block.id)
        if (type !== 'user')
          continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.startsWith(SUMMARY_START))
          texts = []
        // A look that the path guard refused, or that failed, is an error.
        if (block.type === 'tool_result' && block.is_error !== true && looks.has(block.tool_use_id)) {
          const text = typeof block.content === 'string' ? block.content : [block.content].flat().map(part => isPlainObject(part) && typeof part.text === 'string' ? part.text : '').join('')
          texts.push(text)
          hasReadPatch ||= /diff --git |@@ -/.test(text)
        }
      }
    },
  }
}

export function createReviewTranscript(patchReads: Pick<ReviewTranscript, 'hasReadPatch'>): ReviewTranscript {
  const texts: string[] = []
  let lastReply: string | undefined
  let notice: string | undefined
  let firstList: string | undefined
  return {
    take({ type, error, message }) {
      if (!isPlainObject(message) || !Array.isArray(message.content))
        return
      const blocks = message.content.filter(isPlainObject)
      if (type !== 'assistant')
        return
      const text = blocks.map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('').trim()
      lastReply = undefined
      // Claude Code writes its own notices under a name such as `<synthetic>`.
      if (typeof message.model !== 'string' || message.model.startsWith('<')) {
        notice = text || notice
        return
      }
      // This one comes from Claude Code too, but under the name of the model. The notice before it is the cause.
      if (text.startsWith(SECOND_LOOK_FAILED)) {
        firstList = text
        return
      }
      if (text)
        texts.push(text)
      if (blocks.some(block => block.type === 'tool_use') || readKnownReply(text))
        notice = undefined
      if (text && !error && blocks.length === message.content.length && blocks.every(block => block.type === 'text'))
        lastReply = text
    },
    get texts() { return texts },
    get lastReply() { return lastReply },
    get notice() { return notice },
    get firstList() { return firstList },
    get hasReadPatch() { return patchReads.hasReadPatch },
  }
}

/** Reads a reply that is one whole list. Claude Code allows no other words, but two known sentences can stand beside an empty list. */
function readKnownReply(reply: string): { list: string, items: unknown[], before: string, after: string } | undefined {
  const list = reply.startsWith('[') ? reply : reply.match(LIST)?.[0] ?? ''
  const items = parseList(list.replace(LIST, '$1'))
  const [before = '', after = '', ...more] = list ? reply.split(list).map(part => part.trim()) : []
  if (!items || more.length > 0)
    return undefined
  const isKnown = (!before && !after) || (items.length === 0 && (before ? before === CLEAN_LINES[0] && !after : after === LEFT_OUT.reply))
  return isKnown ? { list, items, before, after } : undefined
}

/** True if the text that Claude Code prints lists this many problems, and says nothing else. */
function countsProblems(printed: string, count: number): boolean {
  const [headline = '', ...blocks] = printed.split(/\n{2,}/)
  // 2.1.301 to 2.1.325 add the last words for two or more problems.
  return Number(/^(\d+) findings?(?: \([^)]*\))?(?:, most severe first)?:$/.exec(headline)?.[1]) === count && blocks.every(block => /^(?:\d+\. |\s)/.test(block))
}

/**
 * Returns the result of a finished review, or undefined. A review counts as finished only with proof:
 * the reviewer read the patch, its last message is one whole list, and the whole text that Claude Code
 * prints says the same as that list. Everything else is not finished, also an ending that no version has
 * today. Add an ending here only after you have seen it in the real program.
 */
export function readFinishedReview(printed: string, { lastReply, hasReadPatch }: Pick<ReviewTranscript, 'lastReply' | 'hasReadPatch'>, workspaceDir: string): { findings: ReviewFindingProposal[], words: string } | undefined {
  const reply = lastReply === undefined || !hasReadPatch ? undefined : readKnownReply(lastReply)
  if (!reply)
    return undefined
  const { list, items, before, after } = reply
  const text = printed.trim()
  const isConfirmed = after
    ? text === LEFT_OUT.printed
    : items.length > 0
      ? text === lastReply || countsProblems(text, items.length)
      : [list, ...CLEAN_LINES].some(line => text === (before ? `${before}\n\n${line}` : line))
  const findings = items.flatMap(item => readFinding(item, workspaceDir) ?? [])
  return isConfirmed && findings.length === items.length
    ? { findings, words: after ? LEFT_OUT_SENTENCE : '' }
    : undefined
}

/**
 * True when all proof of a finished review is there, but the words around the list or the line of Claude Code are new.
 * The words can say that a part was not checked, so the review is still not Ready. A person must read them.
 */
export function isOnlyUnconfirmed(printed: string, { lastReply, notice, firstList, hasReadPatch }: ReviewTranscript, workspaceDir: string): boolean {
  if (lastReply === undefined || notice !== undefined || firstList !== undefined || !hasReadPatch)
    return false
  const lists = parseList(lastReply) ? [lastReply] : [...lastReply.matchAll(LIST)].map(match => match[1]!)
  const items = lists.length === 1 ? parseList(lists[0]!) : undefined
  const counted = /^(\d+) findings?\b/m.exec(printed)?.[1]
  return items !== undefined
    && items.every(item => readFinding(item, workspaceDir) !== undefined)
    && (counted === undefined || Number(counted) === items.length)
}

/**
 * Reads what a review holds that did not finish. The caller must mark it as partial.
 * Claude keeps its first list when the second look fails, and a last reply is final after a normal end.
 * Any other list was still being checked, so its problems become notes.
 */
export function readUnfinishedReview({ texts, lastReply, firstList }: ReviewTranscript, workspaceDir: string, isNormalEnd: boolean): { findings: ReviewFindingProposal[], words: string } {
  // The newest list that names a problem. Showing a problem that Claude dropped is better than losing one.
  const readNewest = (parts: readonly string[]): ReviewFindingProposal[] => parts
    .flatMap(part => parseList(part) ? [part] : [...part.matchAll(LIST)].map(match => match[1]!))
    .map(list => (parseList(list) ?? []).flatMap(item => readFinding(item, workspaceDir) ?? []))
    .findLast(findings => findings.length > 0) ?? []
  const final = firstList ?? (isNormalEnd ? lastReply : undefined)
  const kept = final === undefined ? [] : readNewest([final])
  const words = (lastReply ?? (firstList === undefined ? '' : texts.at(-1)) ?? '')
    .replace(LIST, (block, list: string) => parseList(list) ? '' : block)
    // The second sentence of this one is meant for Claude itself.
    .replace(LEFT_OUT.reply, LEFT_OUT_SENTENCE)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return {
    findings: kept.length > 0 ? kept : readNewest(texts).map(finding => ({ ...finding, confidence: UNCHECKED_CONFIDENCE })),
    words: CLEAN_LINES.includes(words) || parseList(words) || (firstList !== undefined && words === LEFT_OUT_SENTENCE) ? '' : words,
  }
}
