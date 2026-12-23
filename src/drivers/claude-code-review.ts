import type { ReviewFindingProposal } from '../protocol.ts'
import { partialNotice } from '../partial-review.ts'
import { parseJsonSafely } from '../proposal-payload.ts'
import { isPlainObject } from '../types.ts'

/**
 * Starts Claude Code's own `/code-review`. The command normally reads the diff with git, which needs a
 * shell. A shell could read the person's login, so it gets the patch as a file instead.
 * This text is fixed. Never add text from a repository or a pull request to it.
 */
export const CODE_REVIEW_COMMAND = `/code-review medium .pulld-diff.patch

That file holds the whole diff under review. Read it with the Read tool. The other files here are the repository after the change. There is no git and no shell here, and you need neither. Give each line number as it is in the source file, not as a row of the patch.`

const MAX_TITLE_CHARS = 200
// The command gives no confidence. These fixed values only decide what blocks and what is a note.
const KINDS = {
  important: { severity: 'high', confidence: 80 },
  nit: { severity: 'medium', confidence: 60 },
  pre_existing: { severity: 'medium', confidence: 60, scope: 'existing' },
} as const satisfies Record<string, Pick<ReviewFindingProposal, 'severity' | 'confidence' | 'scope'>>

/** Listed, but below the level that blocks. */
const UNCHECKED_CONFIDENCE = 60

export type CodeReviewAnswer
  = | { _tag: 'Read', findings: ReviewFindingProposal[] }
    | { _tag: 'Unreadable' }

function readFinding(item: unknown, workspaceDir: string): ReviewFindingProposal | undefined {
  if (!isPlainObject(item) || typeof item.summary !== 'string' || !item.summary.trim())
    return undefined
  const isSecurityNit = item.severity === 'nit' && item.category === 'security'
  const kind = isSecurityNit ? KINDS.important : KINDS[item.severity as keyof typeof KINDS]
  if (!kind)
    return undefined
  const [problem = '', fix = ''] = item.summary.trim().split(/\s*\bFix:\s*/, 2)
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

/** The JSON lists that the reviewer printed, oldest first. It can print a draft, check more, and print the final list. */
function findLists(reviewerTexts: readonly string[]): string[] {
  return reviewerTexts.flatMap(text => [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```/g)].map(match => match[1]!))
}

/**
 * Reads the last whole list of a review that ran out of time. The reviewer had not finished checking it,
 * so every problem becomes a note. The notice makes the review partial, which is never Ready.
 */
export function readUnfinishedReview(reviewerTexts: readonly string[], workspaceDir: string): ReviewFindingProposal[] {
  for (const list of findLists(reviewerTexts).reverse()) {
    const items = parseJsonSafely(list)
    if (!Array.isArray(items))
      continue
    const findings = items.map(item => readFinding(item, workspaceDir)).filter(finding => finding !== undefined)
    if (findings.length === 0)
      return []
    return [
      ...findings.map(finding => ({ ...finding, confidence: UNCHECKED_CONFIDENCE })),
      partialNotice('Time ran out while Claude was still checking these problems, so some may be wrong and others may be missing'),
    ]
  }
  return []
}

/**
 * Reads the list that the command's reviewer returned. `printed` is the text that Claude Code shows a person.
 * The two must agree. A review is clean only when the list is there, is complete and is empty.
 */
export function readCodeReview(printed: string, reviewerTexts: readonly string[], workspaceDir: string): CodeReviewAnswer {
  const blocks = findLists(reviewerTexts)
  const items = parseJsonSafely(blocks.at(-1) ?? reviewerTexts.at(-1) ?? '')
  if (!Array.isArray(items))
    return { _tag: 'Unreadable' }
  const findings = items.map(item => readFinding(item, workspaceDir)).filter(finding => finding !== undefined)
  const printedCount = Number(/^(\d+) findings?\b/m.exec(printed)?.[1] ?? 0)
  return findings.length === items.length && findings.length >= printedCount
    ? { _tag: 'Read', findings }
    : { _tag: 'Unreadable' }
}
