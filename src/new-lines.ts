import type { ReviewResult } from './core/result.ts'
import type { MergeRisk } from './presets/merge-risk.ts'
import type { SafeOutputProposal } from './protocol.ts'
import { createHash } from 'node:crypto'
import { isFinished, readResultMarker } from './core/result.ts'
import { githubObject } from './github-auth.ts'
import { isBlockingFinding } from './presets/scoring.ts'
import { extractReviewedBaseRef, extractReviewedSha } from './review-format.ts'

/**
 * A later push often adds a few lines to a change that a review already read. Then the next review
 * reads those lines, and checks each earlier problem. Our own comment holds everything that this needs.
 * Any doubt means that the whole change is read again.
 */

/** After this many small reviews in a row, the next one reads the whole change. */
export const MAX_SMALL_REVIEWS = 4
/** New lines that are most of the change save too little. */
const MAX_SHARE = 0.6
/** GitHub lists at most this many files when it compares two commits. */
const MAX_COMPARED_FILES = 300
/** The whole change stays beside the new lines, for a reviewer who needs it. */
export const WHOLE_PATCH_FILE = '.pulld-whole.patch'

export interface NewLines {
  /** The commit that the last review read. */
  since: string
  /** The commit of the last review that read the whole change. */
  fullAt: string
  /** Small reviews in a row, with this one. */
  count: number
  patch: string
  paths: ReadonlySet<string>
  last: ReviewResult
}

/** One hash for everything that decides how a review reads a change. Another hash means another review. */
export function hashReviewSettings(settings: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}

/** The last result, if a small review may build on it. */
function readCompleteReview(comment: string, baseRef: string, settings: string): { last: ReviewResult, since: string, full: NonNullable<ReviewResult['full']> } | undefined {
  // Only the lines above the visible text are ours. A finding can hold any text.
  const header = /^(?:<!-- pulld:[^>]+ -->\r?\n)+/.exec(comment.trimStart())?.[0] ?? ''
  const last = readResultMarker(header)
  const since = extractReviewedSha(header)
  if (!last || !since || !isFinished(last) || last.partial || last.omitted || !last.full)
    return
  if (last.settings !== settings || last.full.since >= MAX_SMALL_REVIEWS || extractReviewedBaseRef(header) !== baseRef)
    return
  // Nobody can check a doubt about the change itself, or a request that names no problem, in a few new lines.
  const namesProblem = last.problems.some(problem => problem.state !== 'fixed' && isBlockingFinding(problem))
  return last.result === 'dismiss' || (last.result === 'blocked' && !namesProblem) ? undefined : { last, since, full: last.full }
}

/** Finds what is new since the last review. Undefined means that this review must read the whole change. */
export async function findNewLines(input: {
  comment: string | undefined
  baseRef: string
  headSha: string
  settings: string
  wholePatch: string
  /** What GitHub answers for two commits. Undefined when the answer is missing or cut. */
  compare: (from: string, to: string) => Promise<{ json: unknown, patch: string } | undefined>
  /** Removes secrets. Undefined when a whole file had to go. */
  clean: (patch: string) => string | undefined
  /** True for a file that decides how reviews work. */
  isRuleFile: (path: string) => boolean
}): Promise<NewLines | undefined> {
  const complete = readCompleteReview(input.comment ?? '', input.baseRef, input.settings)
  if (!complete || complete.since === input.headSha.toLowerCase())
    return
  const answer = await input.compare(complete.since, input.headSha)
  const compared = githubObject(answer?.json)
  if (!answer || !compared || !Array.isArray(compared.commits) || !Array.isArray(compared.files))
    return
  // Only new commits on top of the old one. A rebase, a force push or a merge can change what the old lines do.
  const isStraight = compared.status === 'ahead' && compared.behind_by === 0 && compared.total_commits === compared.commits.length
    && compared.commits.every((commit) => {
      const parents = githubObject(commit)?.parents
      return Array.isArray(parents) && parents.length === 1
    })
  const paths = new Set(compared.files.flatMap((file) => {
    const { filename, previous_filename: previous } = githubObject(file) ?? {}
    return [filename, previous].filter(path => typeof path === 'string')
  }))
  if (!isStraight || compared.files.length >= MAX_COMPARED_FILES || [...paths].some(input.isRuleFile))
    return
  const patch = input.clean(answer.patch)
  if (patch === undefined || patch.length > input.wholePatch.length * MAX_SHARE)
    return
  const { last, since, full } = complete
  return { since, fullAt: full.commit, count: full.since + 1, patch: patch.trim() ? patch : '# No line changed since the last review.\n', paths, last }
}

/** Added to the usual instructions of a reviewer. */
export function explainNewLines({ since }: NewLines): string {
  return [
    `An earlier review read this change up to commit ${since}. \`.pulld-diff.patch\` holds only the lines that are new since then.`,
    `Review those lines, and any older line whose behavior they change. The files are at the newest commit, and \`${WHOLE_PATCH_FILE}\` holds the whole change.`,
    'Report a problem in an older line only if a new line causes it.',
    'Before you call an earlier problem "gone" in a file without new lines, open that file and give the line that shows it.',
  ].join('\n')
}

const RISKS = { Contained: 0, Reviewable: 1, Sensitive: 2 }

/** New lines can raise the risk of a change. They say nothing about the lines that made it risky before. */
export function keepHigherRisk(risk: MergeRisk, last: ReviewResult): MergeRisk {
  return last.risk && last.risk !== 'Contained' && RISKS[last.risk] > RISKS[risk._tag]
    ? { _tag: last.risk, reason: last.riskReasons?.[0] ?? 'The last review of the whole change gave it a higher risk.' }
    : risk
}

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

/** Keeps the judgement of the whole change. From a few lines, a reviewer can only object to it. */
export function keepWholeJudgement({ worth, value, valueSignals: _signals, visionFit, scopeFit, ...review }: Review, last: ReviewResult): Review {
  return {
    ...review,
    ...(worth === 0 ? { worth } : {}),
    ...(value === 0 ? { value } : last.value !== undefined ? { value: last.value } : {}),
    ...(visionFit === 'Misaligned' ? { visionFit } : {}),
    ...(scopeFit === 'WrongPremise' ? { scopeFit } : {}),
  }
}
