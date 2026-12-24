import type { ReportedChecks } from '../core/render.ts'
import type { SettledReview } from '../core/settle.ts'
import type { SafeOutputProposal } from '../protocol.ts'
import type { SafePublisherOptions } from './types.ts'
import { agentName, checkTitle, renderReview, renderReviewLabel } from '../core/render.ts'
import { buildReviewReport } from '../core/report.ts'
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
  /** The reviewer saw the changed lines and not the files around them. */
  linesOnly?: boolean
  /** Why the review itself has a gap. It is not an opinion about the change, so the text must never hide it. */
  gap?: string | undefined
  /** Said about a large change, when nothing proves that the reviewer read all of it. */
  unproven?: string | undefined
  /** The checks on this commit when the review ended. */
  checks?: ReportedChecks | undefined
}

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

function describeCaution(reason = ''): string {
  const path = /`[^`]+`/.exec(reason)?.[0]
  return path ? `It changes ${path}. A mistake there can do real harm.` : 'A mistake in this change can do real harm.'
}

/** The words under the hidden lines of our comment on a pull request. */
export function renderReviewComment(options: SafePublisherOptions, proposal: Review, settled: Pick<SettledReview, 'open' | 'closed'> & { lostBlockers: number }, input: { header: string, suggestUpdate: boolean }): { body: string, title: string } {
  const { facts = {}, riskFlag, partial, diffText } = options
  const clean = (text: string) => neutralizeGitHubMarkdown(text, { mode: 'pr-body' })
  const files = facts.files ?? splitDiffFiles(diffText ?? '').length
  const lost = partial?.unreadParts ?? []
  const gap = partial && lost.length > 0 ? partial.gap : partial?.reason ?? (facts.gap && clean(facts.gap))
  const report = buildReviewReport({
    repository: options.repository,
    ...(options.headSha ? { headSha: options.headSha } : {}),
    review: { ...proposal, body: clean(proposal.body) },
    open: settled.open.map(finding => ({ ...finding, summary: clean(finding.summary), proof: clean(finding.proof), ...(finding.fix ? { fix: clean(finding.fix) } : {}) })),
    closed: settled.closed.map(problem => ({ ...problem, summary: clean(problem.summary) })),
    // GitHub can refuse an inline comment, so the notes of an old release stay here too.
    ...(proposal.findings ? {} : { prose: [clean(proposal.body), proposal.comments.map(note => `- \`${note.path}:${note.line}\` ${clean(note.body)}`).join('\n')].filter(Boolean).join('\n\n') }),
    ...(facts.leftOut ? { textLeftOut: facts.leftOut } : {}),
    suggestUpdate: input.suggestUpdate,
    ...(settled.lostBlockers > 0 ? { lostBlockers: settled.lostBlockers } : {}),
    ...(files > 0 ? { files } : {}),
    diffText: diffText ?? '',
    ...(facts.title ? { title: facts.title } : {}),
    ...(options.unreadFiles?.length ? { built: options.unreadFiles } : {}),
    ...(facts.linesOnly ? { linesOnly: true } : {}),
    ...(facts.checks ? { checks: facts.checks } : {}),
    ...(gap
      ? { partial: { reason: [gap, facts.unproven].filter(Boolean).join('. ').replace('..', '.'), ...(partial?.omittedFiles ? { omittedFiles: partial.omittedFiles } : {}) } }
      : facts.unproven ? { partial: { reason: facts.unproven, isUnproven: true } } : {}),
    ...(options.securityCheckSkipped ? { securityCheckSkipped: true } : {}),
    ...(lost.length > 0 ? { lostAnswer: lost } : {}),
    // Without the diff, only the paths can tell that a person must look.
    ...(diffText === undefined && riskFlag?.kind === 'delicate' ? { caution: describeCaution(riskFlag.reason) } : {}),
    ...(partial?.previousBlocked ? { notCleared: true } : {}),
    ...(options.autoMergeEnabled ? { autoMerge: true } : {}),
  })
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
  const body = `${input.header}\n${renderReview(report, label, { room: GITHUB_BODY_LIMIT - input.header.length - 100, controls: options.showControls ?? true, program: programName(options) })}`
  return { body, title: checkTitle(report) }
}
