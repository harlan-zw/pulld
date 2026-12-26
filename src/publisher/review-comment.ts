import type { MissingSecurityCheck, ReportedChecks, ReviewReport } from '../core/render.ts'
import type { SettledReview } from '../core/settle.ts'
import type { SafeOutputProposal } from '../protocol.ts'
import type { ReviewRiskFlag } from '../review-format.ts'
import type { SafePublisherOptions } from './types.ts'
import { closedBlockers, describeClosed } from '../core/closing.ts'
import { findRemembered } from '../core/memory.ts'
import { agentName, asksPerson, checkTitle, hasSmallerProblem, renderReview, renderReviewLabel } from '../core/render.ts'
import { buildReviewReport } from '../core/report.ts'
import { isUncheckedBlocker } from '../core/settle.ts'
import { hasAdvisoryFindingRisk } from '../presets/scoring.ts'
import { splitDiffFiles } from '../review-diff.ts'
import { cleanDisclosureText, GITHUB_BODY_LIMIT, labelBrand, labelFooter, programName, sanitizeHttpsUrl } from '../review-format.ts'
import { neutralizeGitHubMarkdown } from '../scrubber.ts'

/** What only the caller knows about the change. The comment tells a person what was read. */
export interface ReviewFacts {
  /** Changed files, as GitHub lists them. */
  files?: number
  title?: string
  /** Text by outside people that the reviewer did not get. */
  leftOut?: string
  /** Why this review ran, although the author asked for none. */
  skipRefused?: string
  /** The reviewer saw the changed lines and not the files around them. */
  linesOnly?: boolean
  /** Why the review itself has a gap. It is not an opinion about the change, so the text must never hide it. */
  gap?: string | undefined
  /** Only the separate security check is missing. */
  security?: MissingSecurityCheck
  /** Said about a large change, when nothing proves that the reviewer read all of it. */
  unproven?: string | undefined
  /** The checks on this commit when the review ended. */
  checks?: ReportedChecks | undefined
  alreadyMerged?: ReviewReport['alreadyMerged']
  newLines?: ReviewReport['newLines']
  /** What an earlier full review said about the change. */
  about?: string
  /** Words from an earlier review that asked a person to check something. */
  words?: string
}

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

/** Why the rules of the repository ask a person to look, for the reasons that name no file. */
const RISK_WORDS: Partial<Record<string, string>> = {
  'critical change': 'It changes something very important, so a person must agree.',
  'fork PR': 'It comes from a fork, so a maintainer must look.',
  'scope creep': 'It does more than its title says.',
  'vision check': 'It may not fit what this project is for.',
  'human decision': 'The reviewer says that a person must decide something here.',
  'unverified assumptions': 'The reviewer had to assume something that it could not check.',
  'architecture concern': 'The reviewer has a doubt about how the code is built.',
  'medium risk': 'The reviewer sees some risk in it.',
  'production change': 'The rules of this repository ask a person to read each change to the code.',
}

const ASKED_BY_RULES = 'The rules of this repository ask a person to read it.'
/** The rules write their reasons for a log. These are the ones with words that only we know. */
const REASON_WORDS: readonly [RegExp, string][] = [
  [/ is a (?:protected|sensitive) path\b/, ASKED_BY_RULES],
  [/^`[^`]+` is removed, so dependency/, 'It is removed, so other versions of packages can come in.'],
  [/^Lockfile changes|^`[^`]+` is a lockfile\b/, 'It changes the versions of packages.'],
  [/^Removing test coverage/, 'It removes tests.'],
  [/^Binary file changes/, 'It holds a file that nobody can read as text.'],
]

/** The result says that a person must look. The text says why, and names the file when there is one. */
function describeRisk({ label, reason = '' }: ReviewRiskFlag): Pick<ReviewReport, 'read' | 'caution' | 'heedNotes'> {
  if (label === 'advisory findings')
    return { caution: 'The reviewer is sure about some of them.', heedNotes: true }
  const words = RISK_WORDS[label]
  if (words)
    return { caution: words }
  const [start, path] = /^`([^`]+)` (?=is )/.exec(reason) ?? []
  const why = REASON_WORDS.find(([pattern]) => pattern.test(reason))?.[1]
  if (start && path)
    return { read: { path, reason: why ?? `It ${reason.slice(start.length)}` } }
  return { caution: why ?? (reason || ASKED_BY_RULES) }
}

/** What our comment on a pull request says. The hidden result must never say more than this. */
export function reportReview(options: SafePublisherOptions, proposal: Review, settled: Pick<SettledReview, 'open' | 'closed'> & { lostBlockers: number }, input: { suggestUpdate: boolean }): ReviewReport {
  const { facts = {}, riskFlag, partial, diffText } = options
  const clean = (text: string) => neutralizeGitHubMarkdown(text, { mode: 'pr-body' })
  const files = facts.files ?? splitDiffFiles(diffText ?? '').length
  const lost = partial?.unreadParts ?? []
  const security = partial?.security ? { state: 'not finished' as const, ...partial.security } : facts.security
  const gap = partial?.security ? undefined : partial && lost.length > 0 ? partial.gap : partial?.reason ?? (facts.gap && clean(facts.gap))
  const report = buildReviewReport({
    repository: options.repository,
    ...(options.headSha ? { headSha: options.headSha } : {}),
    review: { ...proposal, body: clean(proposal.body) },
    open: settled.open.map(finding => ({ ...finding, summary: clean(finding.summary), proof: clean(finding.proof), ...(finding.fix ? { fix: clean(finding.fix) } : {}) })),
    closed: settled.closed.map(problem => ({ ...problem, summary: clean(problem.summary) })),
    // GitHub can refuse an inline comment, so the notes of an old release stay here too.
    ...(proposal.findings ? {} : { prose: [clean(proposal.body), proposal.comments.map(note => `- \`${note.path}:${note.line}\` ${clean(note.body)}`).join('\n')].filter(Boolean).join('\n\n') }),
    ...(facts.leftOut ? { textLeftOut: facts.leftOut } : {}),
    ...(facts.skipRefused ? { skipRefused: facts.skipRefused } : {}),
    suggestUpdate: input.suggestUpdate,
    ...(settled.lostBlockers > 0 ? { lostBlockers: settled.lostBlockers } : {}),
    ...(files > 0 ? { files } : {}),
    diffText: diffText ?? '',
    ...(facts.title ? { title: facts.title } : {}),
    ...(options.unreadFiles?.length ? { built: options.unreadFiles } : {}),
    ...(facts.alreadyMerged ? { alreadyMerged: facts.alreadyMerged } : {}),
    ...(facts.newLines ? { newLines: facts.newLines } : {}),
    ...(facts.about ? { about: facts.about } : {}),
    ...(facts.words ? { words: facts.words } : {}),
    ...(facts.linesOnly ? { linesOnly: true } : {}),
    ...(facts.checks ? { checks: facts.checks } : {}),
    ...(gap
      ? { partial: { reason: [gap, facts.unproven].filter(Boolean).join('. ').replace('..', '.'), ...(partial?.omittedFiles ? { omittedFiles: partial.omittedFiles } : {}) } }
      : facts.unproven ? { partial: { reason: facts.unproven, isUnproven: true } } : {}),
    ...(options.securityCheckSkipped ? { securityCheckSkipped: true } : {}),
    ...(lost.length > 0 ? { lostAnswer: lost } : {}),
    ...(security ? { security } : {}),
    ...(partial?.failedCommit && !partial.reason.includes('review check fails') ? { failsCheck: true } : {}),
    ...(partial?.previousBlocked ? { notCleared: true } : {}),
    ...(options.autoMergeEnabled ? { autoMerge: true } : {}),
  })
  if (options.wantsAutoMerge && hasSmallerProblem(report.notes))
    report.autoMergeWaits = true
  // Everything is decided from the full list. While something blocks, every remark stays in sight.
  if (report.problems.length === 0 && !settled.lostBlockers && !settled.closed.some(isUncheckedBlocker)) {
    const remembered = findRemembered(report.notes, options.memories ?? [])
    report.folded = [...remembered].map(([{ summary }, { url }]) => ({ summary, url }))
    report.notes = report.notes.filter(note => !remembered.has(note))
  }
  const closed = closedBlockers(options.closed ?? [])
  if (closed.length > 0)
    report.closed = closed.map(one => describeClosed({ ...one, problem: { ...one.problem, summary: clean(one.problem.summary) } }))
  const risk = riskFlag ?? (hasAdvisoryFindingRisk(settled.open) ? { kind: 'review' as const, label: 'advisory findings' } : undefined)
  // Its own words name a better reason, when they have one.
  if (!risk || asksPerson(report))
    return report
  return { ...report, ...describeRisk({ ...risk, reason: clean(risk.reason ?? '') }) }
}

/** The words under the hidden lines of our comment on a pull request. */
export function renderReviewComment(options: SafePublisherOptions, report: ReviewReport, header: string): { body: string, title: string } {
  // The label says already that a machine wrote it.
  const disclosure = cleanDisclosureText(options.identity?.disclosure).replace(/^Automated by .*/i, '')
  const agent = agentName(options.backend, options.model)
  const runUrl = sanitizeHttpsUrl(options.runUrl)
  const policyUrl = sanitizeHttpsUrl(options.policyUrl)
  const label = renderReviewLabel({
    ...(agent ? { agent } : {}),
    ...(runUrl ? { runUrl } : {}),
    ...(policyUrl ? { policyUrl } : {}),
    brand: labelBrand(options),
    footer: [disclosure, labelFooter(options)].filter(Boolean).join(' · '),
  })
  const body = `${header}\n${renderReview(report, label, { room: GITHUB_BODY_LIMIT - header.length - 100, controls: options.showControls ?? true, canDismiss: options.showControls === true, ...(options.remembers ? { remembers: true } : {}), program: programName(options) })}`
  return { body, title: checkTitle(report) }
}
