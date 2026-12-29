import type { ReviewFindingProposal } from '../protocol.ts'
import type { MergedFiles } from '../review-diff.ts'
import type { FollowedProblem } from './follow.ts'
import type { ReviewResult, StoredProblem } from './result.ts'
import type { FileToRead } from './warn.ts'
import { formatActionCheckbox } from '../interactive-controls.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { isBuiltFile } from '../review-diff.ts'
import { commitLink, describeLostBlockers, describeSkippedSecurityCheck, escapeBlockStart, findingLocation, FOLLOW_UP_CONFIDENCE_FLOOR, GITHUB_BODY_LIMIT, isListedFollowUpFinding, MIXED_UP_LINE, NOT_CLEARED_LINE, plural, UPDATE_HINT } from '../review-format.ts'
import { isSmallRemark } from './memory.ts'
import { blocksMerge } from './result.ts'

/** What a person needs to know. No score, no setting and no inside word goes in here. */
export interface ReviewReport {
  repository?: string
  headSha?: string
  /** Problems to fix before a merge. */
  problems: readonly ReportedFinding[]
  /** The ids of those that no reply can close. Each of them gets a box. */
  withoutReply?: readonly string[]
  /** Serious, but the reviewer could not confirm them. */
  possible: readonly ListedFinding[]
  notes: readonly ListedFinding[]
  /** Notes that a person called intentional on another pull request. They count as before, and only stand in a list of their own. */
  folded?: readonly { summary: string, url: string }[]
  /** The review as one text, from a release that sent no list of findings. */
  prose?: string
  /** Problems that would block the merge, and that a person closed. One line for each. */
  closed?: readonly string[]
  /** Problems from earlier reviews that are no longer open. */
  earlier?: readonly StoredProblem[]
  suggestUpdate?: boolean
  /** Problems that other reviewers and people raised. */
  followed?: readonly FollowedProblem[]
  /** Their threads that did not fit in this review. */
  followedLeft?: number
  /** GitHub did not return their comments. */
  followFailed?: boolean
  /** Blocking problems of an earlier review that our comment lost, and that nobody found again. */
  lostBlockers?: number
  /** The one file that a person should read. */
  read?: FileToRead
  /** Why the change itself may be wrong. */
  doubt?: string
  /** Text by outside people that the reviewer did not get. */
  textLeftOut?: string
  /** Why this review ran, although the author asked for none. */
  skipRefused?: string
  /** Why a person should look, when nobody has the diff. */
  caution?: string
  /** The caution is about the notes, so the first line points there. */
  heedNotes?: boolean
  /** GitHub merges by itself when the checks pass. */
  autoMerge?: boolean
  /** Auto-merge would be on without a smaller problem. */
  autoMergeWaits?: boolean
  /** What the pull request does, in the words of the reviewer. */
  change?: string
  /** Words of the reviewer that say more than its list. Nothing may claim a clean result over them. */
  words?: string
  /** The words end in a request to check one thing. They can still name a fault, so the first line never says that nothing was found. */
  asksForCheck?: boolean
  files: number
  /** Set when this review read only the lines that came after `since`. */
  newLines?: { since: string, fullAt: string }
  /** Changed files that nobody can read as text, such as an image. */
  unreadable?: readonly string[]
  /** Changed files that a tool wrote. The reviewer does not read them. */
  built?: readonly string[]
  /** Changed files that only came with a merge of the default branch. The reviewer does not read them. */
  alreadyMerged?: MergedFiles<readonly string[]>
  /** The reviewer saw the changed lines and not the files around them. */
  linesOnly?: boolean
  /** Set when the reviewer did not see the whole change. */
  partial?: {
    reason: string
    omittedFiles?: readonly string[]
    /** The reviewer got the whole change, and nothing proves that it read all of it. */
    isUnproven?: boolean
  }
  /** Only the separate security check is missing. The reviewer read the change itself. */
  security?: MissingSecurityCheck
  /** Our own check fails for this review. GitHub can then refuse the merge, so the text says it. */
  failsCheck?: boolean
  /** What is missing from the answer of the reviewer, for example because time ran out. */
  lostAnswer?: readonly string[]
  /** The reviewer finished, but its last words are new to this version. This says so. */
  unconfirmed?: string
  /** The reviewer named only the important problems, and left out smaller ones. */
  leftOutSmaller?: boolean
  /** One sentence about work in this folder that no review saw. */
  leftOut?: string
  /** An earlier review blocked the merge, and this one did not cover enough to clear it. */
  notCleared?: boolean
  /** The change needs a separate security check. It did not run, because there are problems to fix first. */
  securityCheckSkipped?: boolean
  /** One earlier problem can be two, and nobody can tell which place is fixed. */
  mixedUp?: boolean
  /** The checks on this commit, as GitHub reported them. Missing when nobody read a result. */
  checks?: ReportedChecks
  /** What changed on GitHub during the review. It belongs in every result. */
  moved?: string
}

export interface MissingSecurityCheck {
  /** A new run can finish a check that started. */
  state: 'not finished' | 'not run'
  /** Whole sentences. */
  cause?: string
}

export interface ReportedChecks {
  /** `skipped`: every check ended, and none ran. GitHub lets the merge through. `none`: no check ran yet. `unread`: GitHub did not show them. */
  state: 'passed' | 'failed' | 'running' | 'skipped' | 'none' | 'unread'
  /** The check that failed, and its page. */
  name?: string
  url?: string
  /** Checks that did not pass and that this repository does not wait for. */
  optional?: readonly OptionalCheck[]
}

export interface OptionalCheck {
  name: string
  state: 'failed' | 'running'
  url?: string
}

/** With an id, a person can tick a box to file or dismiss it. */
type ListedFinding = ReviewFindingProposal & { id?: string }

export type ReportedFinding = ReviewFindingProposal & {
  /** The reviewer could not tell if an earlier problem is fixed. */
  unconfirmed?: boolean
  /** An earlier commit had it, and this review saw it again. A person who just pushed must see that we looked. */
  stillThere?: boolean
  /** One line for all of them says why nobody can tell. */
  unsure?: boolean
  /** The changed line itself. */
  quote?: string
}
/** `running`: nothing found, and the checks have not finished. */
export type ReviewOutcome = 'clear' | 'running' | 'look' | 'problems' | 'partial'

export interface ReviewLabel {
  agent?: string | undefined
  runUrl?: string | undefined
  policyUrl?: string
  /** The link and mark after "by". Empty for a paid key. */
  brand: string
  /** The words of a key holder. */
  footer?: string
}

export const FOLLOW_FAILED = 'The comments of other reviewers were not checked.'
const MAX_STILL_THERE = 5
const MAX_PROSE_CHARS = 20_000
const MAX_NAMED_FILES = 2
const MAX_LOST_PARTS = 10
/** More smaller problems than this would bury the first line. The rest is one click away. */
export const MAX_IN_SIGHT = 3
export const CHECKS_RUNNING = 'Checks are still running.'
/** Stays true for ever, for a comment that nobody updates any more. */
export const CHECKS_UNFINISHED = 'Your checks had not finished when this review ended.'

export function reviewOutcome(report: ReviewReport): ReviewOutcome {
  if (report.problems.length > 0)
    return 'problems'
  if (report.partial || report.security)
    return 'partial'
  if (needsLook(report) || report.checks?.state === 'failed')
    return 'look'
  return awaitsChecks(report) ? 'running' : 'clear'
}

/** Nobody knows the result of the checks yet. */
function awaitsChecks({ checks }: ReviewReport): boolean {
  return checks?.state === 'running' || checks?.state === 'none' || checks?.state === 'unread'
}

/** The text asks a person for something, apart from the checks. Then no label may say that the change is ready. */
export function asksPerson(report: ReviewReport): boolean {
  return report.problems.length > 0 || Boolean(report.partial || report.security) || needsLook(report)
}

/** Something in the change itself, apart from its checks. */
function needsLook(report: ReviewReport): boolean {
  return stillThere(report).length > 0 || Boolean(report.read || report.doubt || report.lostAnswer || report.unconfirmed || report.words || report.caution || report.prose !== undefined || report.leftOut || report.notCleared || report.closed?.length) || needsEyes(report).length > 0 || report.possible.length > 0 || uncheckedCount(report) > 0 || Boolean(report.built?.length)
}

export function stillThere(report: ReviewReport): FollowedProblem[] {
  return (report.followed ?? []).filter(problem => problem.state === 'still there')
}

const MEDIA = /\.(?:avif|bmp|eot|gif|ico|jpe?g|mp3|mp4|otf|pdf|png|svgz?|ttf|webm|webp|woff2?)$/i

/** Files that only a person can judge. A picture beside code is fine, a program is not. */
function needsEyes({ files, unreadable = [], built = [] }: ReviewReport): readonly string[] {
  return files > 0 && unreadable.length + built.length >= files ? unreadable : unreadable.filter(path => !MEDIA.test(path))
}

function uncheckedCount(report: ReviewReport): number {
  return uncheckedProblems(report).length + (report.lostBlockers ?? 0)
}

function uncheckedProblems(report: ReviewReport): StoredProblem[] {
  return (report.earlier ?? []).filter(problem => problem.state === 'not checked' && (problem.severity === 'critical' || problem.severity === 'high'))
}

/** Shows a tag as text. A stray one could fold away the rest of the comment. Code keeps its own characters. */
function withoutTags(text: string): string {
  return text.split(/(`[^`]*`)/).map((part, index) => index % 2 === 1 ? part : part.replaceAll(/<(?=[a-z/!?])/gi, '&lt;')).join('')
}

export function sentence(text: string): string {
  const clean = withoutTags(text.replaceAll(/\s+/g, ' ').trim())
  return clean === '' || /[.!?]$/.test(clean) ? clean : `${clean}.`
}

/** Keeps the first sentences whole. A person reads two, and the rest is in the log. */
export function brief(text: string, words = 45, sentences = 3): string {
  let kept = ''
  for (const part of sentence(text).split(/(?<=[.!?])\s+(?=[\p{Lu}`[(])/u).slice(0, sentences)) {
    if (kept && `${kept} ${part}`.split(' ').length > words)
      break
    kept = kept ? `${kept} ${part}` : part
  }
  return kept
}

/** A small finding. An unsure one stays in the list, so the count is true. */
export function noteText({ summary, confidence }: Pick<ReviewFindingProposal, 'summary' | 'confidence'>): string {
  return `${sentence(summary)}${confidence < FOLLOW_UP_CONFIDENCE_FLOOR ? ' The reviewer is not sure.' : ''}`
}

function location(report: ReviewReport, finding: Pick<ReviewFindingProposal, 'path' | 'line' | 'side'>): string {
  const link = findingLocation(report.repository, report.headSha, finding.path, finding.line, finding.side)
  return link ? ` See ${link}.` : ''
}

const SMALLER_LEFT_OUT = 'Claude left out smaller ones.'

/** The claim that a person trusts most, so it never says more than the review can prove. */
const CLEAN_WORDS = { found: 'No problems found', important: 'No important problems found', new: 'No new problems found', left: 'No problems left', other: 'No other problems found' } as const

function cleanWords({ kind, smaller }: CleanResult): string {
  return smaller ? CLEAN_WORDS[kind].replace('problems', 'blocking problems') : CLEAN_WORDS[kind]
}

function foundNothing(report: ReviewReport, where = report.leftOut ? ' in the part reviewed' : ''): string {
  return `${cleanWords(cleanResult(report))}${where}`
}

/** The title of the list. It uses the word of the first line, unless that line is about a problem that blocks. */
export function countNotes(report: ReviewReport, notes: readonly ReviewFindingProposal[]): string {
  const isSmaller = reviewOutcome(report) === 'problems' ? notes.some(isListedFollowUpFinding) : cleanResult(report).smaller
  return plural(notes.length, isSmaller ? 'smaller problem' : 'optional note')
}

/** A memory can fold all of them away. They still count, because a memory never opens the way to a merge. */
function describeWaitingMerge(smaller: number): string {
  return smaller === 0
    ? 'Auto-merge stays off because of a small remark that we left out. You can merge yourself.'
    : `Auto-merge stays off because of the smaller ${smaller === 1 ? 'problem. Fix it' : 'problems. Fix them'}, or merge yourself.`
}

/** A person should see one of these before the change merges. An older bug is no reason to hold this change. */
export function hasSmallerProblem(notes: readonly ReviewFindingProposal[]): boolean {
  return notes.some(note => note.scope !== 'existing' && isListedFollowUpFinding(note))
}

export function reviewHeadline(report: ReviewReport): string {
  const outcome = reviewOutcome(report)
  if (outcome === 'problems')
    return `Fix ${plural(report.problems.length, 'problem')} before you merge.`
  if (outcome === 'partial') {
    const unclear = uncheckedProblems(report).length
    const { partial, security } = report
    const missing = security ? `The security check did ${security.state === 'not run' ? 'not run' : 'not finish'}.` : partial?.isUnproven ? '' : 'This review did not read everything.'
    if (unclear > 0 || report.notCleared)
      return `Please check ${unclear > 0 ? plural(unclear, 'earlier problem') : 'the earlier review'}.${missing && ` ${missing}`}`
    if (security && (!partial || partial.isUnproven))
      return `${security.state === 'not run' ? 'Please read this change yourself.' : 'Please run the review again.'} ${missing}`
    return report.partial?.isUnproven
      ? `Please read this large change yourself. ${foundNothing(report)}, but some of it may not have been read.`
      : `Please read the rest yourself. ${foundNothing(report, ' in the part reviewed')}.`
  }
  if (report.lostAnswer)
    return 'Please run the review again. A part of it is missing.'
  if (report.doubt)
    return 'Please check that you want this change.'
  if (report.possible.length > 0)
    return `Please check ${plural(report.possible.length, 'possible problem')}.`
  if (report.unconfirmed)
    return report.words ? 'Please read what the reviewer wrote.' : 'Please check this review yourself.'
  if (report.words)
    return report.asksForCheck ? 'Please check one thing yourself. The reviewer listed no problem.' : 'Please read what the reviewer wrote. It listed no problem.'
  const unchecked = uncheckedCount(report)
  if (unchecked > 0)
    return `Please check ${(report.lostBlockers ?? 0) > 1 ? 'the earlier problems' : plural(unchecked, 'earlier problem')}.`
  if (report.prose !== undefined)
    return 'Please read the review below.'
  const open = stillThere(report).length
  if (open > 0)
    return `Please check ${plural(open, 'problem')} from ${new Set(stillThere(report).map(problem => problem.author)).size === 1 ? 'another reviewer' : 'other reviewers'}.`
  if (report.closed?.length)
    return `Please check ${plural(report.closed.length, 'closed problem')}. ${foundNothing(report)}.`
  const fixed = fixedNow(report).length > 0
  if (report.read)
    return `Please read ${readLink(report)} yourself. ${fixed ? 'The earlier problem is fixed.' : `${foundNothing(report)}.`}`
  if (report.caution)
    return `${report.heedNotes ? 'Please look at the smaller problems below.' : 'Please read this change yourself.'} ${fixed ? 'The earlier problem is fixed.' : `${foundNothing(report)}.`}`
  const eyes = needsEyes(report)
  if (eyes.length > 0) {
    const nothingElse = eyes.length + (report.built?.length ?? 0) >= report.files
    return `Please check ${eyes.length === 1 ? `\`${eyes[0]!.replaceAll('`', '')}\`` : plural(eyes.length, 'file')} yourself. ${nothingElse ? 'There was no text to read.' : fixed ? 'The earlier problem is fixed.' : `${foundNothing(report, ' in the rest')}.`}`
  }
  if (report.built?.length)
    return `Please check that ${report.built.length === 1 ? `\`${report.built[0]!.replaceAll('`', '')}\` matches` : `the ${report.built.length} ${report.built.every(isBuiltFile) ? 'built' : 'generated'} files match`} the code. ${fixed ? 'The earlier problem is fixed.' : report.built.length >= report.files ? 'Nothing else changed.' : `${foundNothing(report, ' in the rest')}.`}`
  if (report.leftOut)
    return `${foundNothing(report)}.${report.leftOutSmaller ? ` ${SMALLER_LEFT_OUT}` : ''}`
  return checksHeadline(cleanResult(report), report.checks?.state)
}

const STATE_LABELS = { 'gone': 'Fixed', 'still there': 'Still there', 'cannot tell': 'Cannot tell' } as const

/** Names the reviewer without an at sign, so nobody gets a notice for each review. */
function followedLine(problem: FollowedProblem): string {
  return `${sentence(problem.problem)} See [${problem.author.replaceAll(/[@[\]`]/g, '')}](${problem.url}).`
}

function followedDetails(report: ReviewReport): string {
  const rest = [...stillThere(report).slice(MAX_STILL_THERE), ...(report.followed ?? []).filter(problem => problem.state !== 'still there')]
  const lines = [
    ...rest.map(problem => `- **${STATE_LABELS[problem.state]}:** ${followedLine(problem)}`),
    ...(report.followedLeft ? [`- ${plural(report.followedLeft, 'older comment')} ${report.followedLeft === 1 ? 'was' : 'were'} not checked.`] : []),
  ]
  const count = (state: FollowedProblem['state']) => (report.followed ?? []).filter(problem => problem.state === state).length
  const summary = [['fixed', count('gone')], ['cannot tell', count('cannot tell')]].filter(([, number]) => number).map(([state, number]) => `${number} ${state}`).join(', ')
  return lines.length > 0 ? `<details><summary>From other reviewers${summary ? `: ${summary}` : ''}</summary>\n\n${lines.join('\n')}\n\n</details>` : ''
}

/** The first line for the title of our own check. It leaves out checks that still run, because nobody updates a title when they end. */
export function checkTitle({ checks, ...report }: ReviewReport): string {
  return reviewHeadline({ ...report, ...(checks?.state === 'failed' ? { checks } : {}) }).replaceAll(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('`', '')
}

/** Says what is missing. When another line comes first, it also says what to do about it. */
export function describeLostAnswer(report: ReviewReport): string {
  const parts = (report.lostAnswer ?? []).map(sentence)
  if (parts.length === 0)
    return report.unconfirmed ? sentence(report.unconfirmed) : ''
  const lead = reviewOutcome(report) === 'look' ? '' : 'A part of this review is missing, so run it again.'
  if (parts.length === 1)
    return [lead, parts[0]].filter(Boolean).join(' ')
  const more = parts.length - MAX_LOST_PARTS
  const list = [...parts.slice(0, MAX_LOST_PARTS), ...(more > 0 ? [`${plural(more, 'more part')} ${more === 1 ? 'is' : 'are'} not shown.`] : [])].map(part => `- ${part}`)
  return [...(lead ? [lead, ''] : []), ...list].join('\n')
}

/** What the first line does not say about a security check that is missing, and about our own check. */
export function describeMissing(report: ReviewReport): string {
  const { security } = report
  const isFirst = reviewOutcome(report) === 'partial'
  return [
    security && !isFirst && `The security check did ${security.state === 'not run' ? 'not run' : 'not finish'}.`,
    security?.cause,
    security && isFirst && uncheckedProblems(report).length === 0 && !report.notCleared && `${foundNothing(report, ' in the rest')}.`,
    report.failsCheck && 'The review check fails until a review finishes.',
  ].filter(Boolean).join(' ')
}

/** Names the file. The link opens the line. */
function readLink({ repository, headSha, read }: ReviewReport): string {
  return read ? findingLocation(repository, headSha, read.path, read.line).replace(/:\d+`/, '`') || `\`${read.path}\`` : ''
}

/** What a green first line needs to know. A real bug can hide in a note, so the line counts them. */
export interface CleanResult {
  kind: keyof typeof CLEAN_WORDS
  notes: number
  /** The reviewer stands behind at least one of them. Half of those were real bugs, so the line never says "no problems" then. */
  smaller?: boolean
}

/** The first line when only the checks can still change it. */
export function checksHeadline(clean: CleanResult, state: ReportedChecks['state'] | 'unfinished' | undefined): string {
  const { kind, notes } = clean
  const result = cleanWords(clean)
  const smaller = kind === 'important' ? ` ${SMALLER_LEFT_OUT}` : ''
  if (state === 'failed')
    return `${result}, but a check failed.${smaller}`
  if (state === 'running')
    return `${result} so far.${smaller} ${CHECKS_RUNNING}`
  if (state === 'none')
    return `${result}, but no test ran.${smaller}`
  if (state === 'unread')
    return `${result}, but we could not read your checks.${smaller}`
  if (state === 'unfinished')
    return `${result}.${smaller} Look at your checks before you merge.`
  return `${kind === 'left' ? 'Fixed. ' : ''}${result}.${smaller}${notes > 0 ? ` ${plural(notes, clean.smaller ? 'smaller problem' : 'optional note')}.` : ''}`
}

/** Hidden places in a comment whose checks can still end, or can run again after a failure. `updateChecks` writes only there. */
export const CHECKS_COVERAGE_SPOT = '<!-- pulld:checks:coverage -->'
export function checksHeadlineSpot({ kind, notes, smaller }: CleanResult): string {
  return `<!-- pulld:checks:${kind}:${notes}${smaller ? ':smaller' : ''} -->`
}

function cleanResult(report: ReviewReport): CleanResult {
  const { notes, leftOutSmaller } = report
  const kind = report.closed?.length ? 'other' : fixedNow(report).length > 0 ? 'left' : leftOutSmaller ? 'important' : notes.length > 0 && !report.folded?.length && notes.every(note => note.scope === 'existing') ? 'new' : 'found'
  // The words of the other two are true beside a smaller problem. `heedNotes` keeps the line the same when a memory folds them away.
  const isSmaller = kind !== 'important' && kind !== 'new' && (report.heedNotes === true || notes.some(isListedFollowUpFinding))
  return { kind, notes: notes.length, ...(isSmaller ? { smaller: true } : {}) }
}

function fixedNow(report: ReviewReport): StoredProblem[] {
  return (report.earlier ?? []).filter(problem => problem.state === 'fixed' && problem.commit === report.headSha)
}

/** A serious finding is here because nobody could prove it. A smaller one is here because it is an older bug. */
export function whyPossible(finding: ReviewFindingProposal): string {
  return finding.severity === 'medium' && finding.scope === 'existing' ? 'It was there before this change.' : 'The reviewer could not confirm this.'
}

function isNote(problem: StoredProblem): boolean {
  return problem.severity === 'medium' || problem.severity === 'low'
}

/** Whoever writes the workflow chooses the name. In a code span it cannot mention or link anything. */
function checkName({ name, url }: { name?: string, url?: string }): string {
  const clean = name?.replaceAll(/[[\]()`<>@\p{Cc}]/gu, '').trim()
  const shown = clean ? `\`${clean.slice(0, 80)}\`` : 'A check'
  return url?.startsWith('https://') ? `[${shown}](${url})` : shown
}

/** Names the check that failed. A person opens it next. */
export function describeFailedCheck(checks: ReportedChecks | undefined): string {
  return checks?.state === 'failed' ? `${checkName(checks)} failed on this commit.` : ''
}

/** A later result of the checks replaces this line. */
export const OPTIONAL_CHECKS_SPOT = '<!-- pulld:checks:optional -->'
const MAX_NAMED_CHECKS = 3
/** Names the checks that did not pass and do not count, so that nobody misses them. */
export function describeOptionalChecks(checks: ReportedChecks | undefined): string {
  const optional = checks?.optional ?? []
  if (optional.length === 0)
    return ''
  const named = optional.slice(0, MAX_NAMED_CHECKS).map(check => `${checkName(check)} ${check.state === 'failed' ? 'failed' : 'had not finished'}`)
  const left = optional.length - named.length
  return `Optional, so not counted: ${named.join(', ')}${left > 0 ? ` and ${left} more` : ''}.`
}

/** Who looked at what. "Read" alone would sound like an order to the person. */
function describeReading(report: ReviewReport, what: string): string {
  const { files, partial, linesOnly, newLines, built = [], alreadyMerged } = report
  const merged = alreadyMerged?.files ?? []
  const unreadable = [...report.unreadable ?? [], ...built]
  const commit = (sha: string | undefined) => commitLink(report.repository, sha)
  const reviewed = `Reviewed ${what}`
  const describeNewLines = ({ since, fullAt }: NonNullable<ReviewReport['newLines']>) => `Reviewed the new lines from ${commit(since)} to ${commit(report.headSha)}. The rest was reviewed at ${commit(fullAt)}.`
  const read = partial?.isUnproven
    ? `${newLines ? describeNewLines(newLines) : `${reviewed}.`} ${sentence(partial.reason)}`
    : partial
      ? `${reviewed}, but only a part of it. ${sentence(partial.reason)}`
      : newLines
        ? describeNewLines(newLines)
        // Without a commit, these are a person's own edits, and they know which files.
        // The reviewer's own words can say that it did not open something, so "all files" would be a guess.
        : files === 0 || ((!report.headSha || report.words) && !linesOnly && unreadable.length + merged.length === 0)
          ? `${reviewed}.`
          : `${reviewed}: ${linesOnly
            ? `only the changed lines of ${plural(files, 'file')}`
            : unreadable.length + merged.length > 0
              ? `${files - unreadable.length - merged.length} of ${plural(files, 'changed file')}`
              : files === 1 ? 'the changed file' : files === 2 ? 'both changed files' : `all ${files} changed files`}.`
  const left = [...partial?.omittedFiles ?? [], ...unreadable]
  const named = (paths: readonly string[]) => `${paths.slice(0, MAX_NAMED_FILES).map(file => `\`${file.replaceAll('`', '')}\``).join(', ')}${paths.length > MAX_NAMED_FILES ? ` and ${paths.length - MAX_NAMED_FILES} more` : ''}`
  return [
    read,
    left.length > 0 && `Not read: ${named(left)}.`,
    built.length > 0 && (built.every(isBuiltFile) ? 'Built files are not read.' : 'Generated files of this size are not read.'),
    alreadyMerged && `Already on \`${alreadyMerged.branch.replaceAll('`', '')}\`, so not read here: ${named(merged)}.`,
    report.leftOutSmaller && !reviewHeadline(report).includes(SMALLER_LEFT_OUT) && SMALLER_LEFT_OUT,
  ].filter(Boolean).join(' ')
}

function describeChecks(report: ReviewReport): string {
  if (!report.checks)
    return 'Tests not run.'
  if (reviewOutcome(report) === 'running')
    return ''
  if (report.checks.state === 'running')
    return CHECKS_RUNNING
  if (report.checks.state === 'none' || report.checks.state === 'skipped')
    return 'Tests not run.'
  if (report.checks.state === 'unread')
    return 'We could not read your checks.'
  return report.checks.state === 'passed' ? 'Checks passed.' : ''
}

/** `what` names the commit, the pull request or a person's own edits. */
export function describeCoverage(report: ReviewReport, what: string): string {
  return [describeReading(report, what), describeChecks(report)].filter(Boolean).join(' ')
}

/** What this review learned about an earlier problem that stays open. `at` names the commit. */
export function describeEarlier({ stillThere, unconfirmed, unsure }: ReportedFinding, at: string): string {
  // One line for all of them says why nobody can tell.
  if (unsure)
    return ''
  return unconfirmed ? 'We could not tell if this is fixed.' : stillThere && at ? `Still there as of ${at}.` : ''
}

function problemBlock(report: ReviewReport, finding: ReportedFinding, index: number, numbered: boolean): string {
  const indent = numbered ? '   ' : ''
  const earlier = describeEarlier(finding, commitLink(report.repository, report.headSha))
  return [
    `${numbered ? `${index + 1}. ` : ''}**${sentence(finding.summary)}**`,
    `${indent}${escapeBlockStart(brief(finding.proof))}${location(report, finding)}`,
    finding.fix && `${indent}**Fix:** ${brief(finding.fix)}`,
    earlier && `${indent}${earlier}`,
  ].filter(Boolean).join('  \n')
}

export function renderReviewLabel({ agent, runUrl, policyUrl, brand, footer }: ReviewLabel): string {
  return `<sub>${[
    `Automated review${brand ? ` by ${brand}` : ''}${agent ? ` with ${agent}` : ''}`,
    runUrl && `[logs](${runUrl})`,
    policyUrl && `[AI policy](${policyUrl})`,
    footer,
  ].filter(Boolean).join(' · ')}</sub>`
}

/** The color of the first line. Green means that nothing is left to do, red that the review itself holds the merge. */
export function reviewColor(report: ReviewReport): 'green' | 'yellow' | 'red' {
  const outcome = reviewOutcome(report)
  if (outcome === 'problems' || report.doubt)
    return 'red'
  return outcome === 'clear' ? 'green' : 'yellow'
}

const DOTS = { green: '🟢', yellow: '🟡', red: '🔴' } as const

/** Everything below the hidden lines. `room` is what they leave of GitHub's limit. */
export function renderReview(report: ReviewReport, label: string, options: { labelFirst?: boolean, room?: number, controls?: boolean, canDismiss?: boolean, remembers?: boolean, program?: string | undefined } = {}): string {
  const at = commitLink(report.repository, report.headSha)
  const outcome = reviewOutcome(report)
  const earlier = report.earlier ?? []
  const fixedLine = (problem: StoredProblem) => `~~${sentence(problem.summary)}~~ Fixed${at ? ` as of ${at}` : ''}.${problem.proofLine ? location(report, { ...(problem.path ? { path: problem.path } : {}), line: problem.proofLine }) : ''}`
  const oldNotes = earlier.filter(problem => isNote(problem) && (problem.state !== 'fixed' || problem.commit === report.headSha))
  const checksText = describeChecks(report)
  const coverage = `${describeReading(report, at || 'this change')}${awaitsChecks(report) || report.checks?.state === 'failed' ? CHECKS_COVERAGE_SPOT : ''}${checksText ? ` ${checksText}` : ''}`
  // Nobody needs a summary of a change that was only partly read while an older problem waits.
  const change = report.change && !(outcome === 'partial' && (report.notCleared || uncheckedProblems(report).length > 0)) ? brief(report.change, 35, 2) : ''
  // Next to a real problem, an uncertain one is only a note. It must still show.
  const listed = outcome === 'problems' ? [...report.possible, ...report.notes] : report.notes
  const fileFirst = outcome === 'look' && !report.lostAnswer && !report.unconfirmed && !report.doubt && !report.words && report.possible.length === 0 && uncheckedCount(report) === 0 && stillThere(report).length === 0
  const readLine = !report.read || outcome === 'problems'
    ? ''
    : fileFirst ? report.read.reason : `Please also read ${readLink(report)}. ${report.read.reason}`

  // Nobody will check these until that computer is updated, so a person needs a way out.
  const canDismiss = report.suggestUpdate && options.canDismiss
  const boxes = ({ id, ...finding }: ListedFinding, indent: string) => options.controls && id
    ? [formatActionCheckbox({ kind: 'file-issue', fingerprint: id }, 'Open an issue for this'), options.remembers && isListedFollowUpFinding(finding) && isSmallRemark(finding) ? formatActionCheckbox({ kind: 'remember', fingerprint: id }, 'Leave out remarks like this in this repository') : formatActionCheckbox({ kind: 'dismiss', fingerprint: id }, 'Dismiss')].map(box => `\n${indent}${box}`).join('')
    : ''

  // Below something that needs a person first, they stay in the closed list.
  const comesFirst = outcome === 'problems' || outcome === 'partial' || (needsLook(report) && !report.heedNotes)
  const inSight = !comesFirst && cleanResult(report).smaller ? report.notes.slice(0, MAX_IN_SIGHT).filter(isListedFollowUpFinding) : []

  const render = (problems: number, notes: number): string => {
    const open = inSight.slice(0, notes)
    const closed = listed.slice(open.length)
    const noteLines = [
      ...closed.slice(0, notes).map(note => `- ${noteText(note)}${location(report, note)}${boxes(note, '  ')}`),
      ...oldNotes.slice(0, notes).map(note => `- ${note.state === 'fixed' ? fixedLine(note) : `${note.state === 'not raised' ? 'Not raised again' : 'Not checked on this commit'}: ${sentence(note.summary)}`}`),
    ]
    const left = report.problems.length - Math.min(problems, report.problems.length)
    const body = [
      `${DOTS[reviewColor(report)]} **${reviewHeadline(report)}**${outcome === 'running' || (outcome === 'look' && !needsLook(report)) ? checksHeadlineSpot(cleanResult(report)) : ''}`,
      ...report.problems.slice(0, problems).map((finding, index) => problemBlock(report, finding, index, report.problems.length > 1) + (options.controls && finding.id && report.withoutReply?.includes(finding.id) ? `\n${report.problems.length > 1 ? '   ' : ''}${formatActionCheckbox({ kind: 'dismiss', fingerprint: finding.id }, 'Dismiss')}` : '')),
      left > 0 && `${plural(left, 'more problem')} did not fit here. The log has ${left === 1 ? 'it' : 'them'}.`,
      report.mixedUp && MIXED_UP_LINE,
      report.securityCheckSkipped && describeSkippedSecurityCheck(outcome === 'problems' ? 'blocked' : 'review'),
      describeLostAnswer(report),
      describeMissing(report),
      report.notCleared && uncheckedProblems(report).length === 0 && NOT_CLEARED_LINE,
      report.doubt && outcome === 'look' && sentence(brief(report.doubt)),
      report.words && `**The reviewer wrote:** ${brief(report.words, 80, 5)}`,
      report.prose?.trim().slice(0, MAX_PROSE_CHARS),
      report.caution && outcome === 'look' && sentence(report.caution),
      ...(outcome === 'problems' ? [] : report.possible.map(finding => `**${sentence(finding.summary)}**  \n${escapeBlockStart(brief(finding.proof, 30))}${location(report, finding)} ${whyPossible(finding)}${boxes(finding, '')}`)),
      ...uncheckedProblems(report).map(problem => `${report.notCleared ? 'This still blocks the merge. ' : ''}Not checked on this commit: ${sentence(problem.summary)}${canDismiss ? `\n${formatActionCheckbox({ kind: 'dismiss', fingerprint: problem.id }, 'Dismiss')}` : ''}`),
      report.lostBlockers && describeLostBlockers(report.lostBlockers),
      report.suggestUpdate && `${UPDATE_HINT.replace('Pulldemon', options.program ?? 'Pulldemon')}${canDismiss ? ' Or tick Dismiss when the problem is fixed.' : ''}`,
      stillThere(report).slice(0, MAX_STILL_THERE).map(problem => `**Still there:** ${followedLine(problem)}`).join('  \n'),
      readLine,
      report.moved && sentence(report.moved),
      fixedNow(report).filter(problem => !isNote(problem)).map(fixedLine).join('  \n'),
      report.closed?.join('  \n'),
      ...open.map(note => `**${sentence(note.summary)}**  \n${escapeBlockStart(brief(note.proof, 30))}${location(report, note)}${note.fix ? `  \n**Fix:** ${brief(note.fix, 30, 1)}` : ''}${boxes(note, '')}`),
      report.followFailed && FOLLOW_FAILED,
      followedDetails(report),
      describeFailedCheck(report.checks),
      report.checks?.optional?.length && `${describeOptionalChecks(report.checks)}${OPTIONAL_CHECKS_SPOT}`,
      report.autoMerge && 'Auto-merge is on. GitHub merges this when every required check passes.',
      report.autoMergeWaits && (outcome === 'clear' || outcome === 'running') && describeWaitingMerge(report.notes.filter(isListedFollowUpFinding).length),
      [change && `**This change:** ${change}`, coverage, report.skipRefused, report.textLeftOut && sentence(report.textLeftOut)].filter(Boolean).join('  \n'),
      noteLines.length > 0 && [
        `<details><summary>${closed.length === 0 ? 'Earlier notes' : open.length > 0 ? `${closed.length} more` : countNotes(report, closed)}</summary>`,
        noteLines.join('\n'),
        '</details>',
      ].join('\n\n'),
      report.folded?.length && [
        `<details><summary>Left out ${plural(report.folded.length, 'small remark')}, because of earlier answers</summary>`,
        report.folded.map(({ summary, url }) => `- ${sentence(summary)} [Why](${url})`).join('\n'),
        '</details>',
      ].join('\n\n'),
    ].filter(Boolean)
    return (options.labelFirst ? [label, ...body] : [...body, label]).join('\n\n')
  }

  const room = options.room ?? GITHUB_BODY_LIMIT
  let problems = report.problems.length
  let notes = Math.max(listed.length, oldNotes.length)
  let text = render(problems, notes)
  while (text.length > room && (notes > 0 || problems > 1)) {
    if (notes > 0)
      notes = Math.floor(notes / 2)
    else
      problems = Math.max(1, Math.floor(problems / 2))
    text = render(problems, notes)
  }
  return text
}

export interface NotReviewed {
  /** `unposted`: the review finished, and GitHub did not take our comment. */
  state: 'reviewing' | 'waiting' | 'busy' | 'paused' | 'spent' | 'kept' | 'limit' | 'skipped' | 'declined' | 'failed' | 'unposted'
  /** Why the author wants no review, in their own words. */
  reason?: string
  /** Another reason than the author. */
  skippedFor?: ReviewResult['skippedFor']
  /** What went wrong, in one sentence. */
  cause?: string
  /** What a person must change first, in whole sentences. A new run alone would end the same way. */
  remedy?: string
  /** Replaces the usual sentence about the merge, when there is a special reason. */
  effect?: string
  /** The last finished review. While no newer one exists, its problems still count. */
  last?: ReviewResult
  repository?: string
  headSha?: string
  runUrl?: string
  /** What a person starts, when a paid key hides our name. */
  program?: string | undefined
  /** Changed files, while a review runs. */
  files?: number
  /** Whose plan reached its limit. `resets` is when a new try makes sense. */
  plan?: string
  resets?: string
  /** The review check failed, so it can hold the merge. The text must never deny that. */
  blocks?: boolean
  /** Nobody could confirm that GitHub will not merge this commit by itself. */
  autoMergeMayBeOn?: boolean
}

export const MAY_MERGE = 'Auto-merge may still be on. Turn it off before you merge.'

/** What the last finished review still asks for. */
function lastFound(last: ReviewResult | undefined): string {
  const open = (last?.problems ?? []).filter(problem => problem.state !== 'fixed' && isBlockingFinding(problem)).length
  return open > 1 ? `${open} problems` : open === 1 || blocksMerge(last) ? 'a problem' : ''
}

/** The first line without the dot, for the title of a check. */
export function notReviewedHeadline(input: NotReviewed): string {
  return /\*\*(.+)\*\*/.exec(renderNotReviewed(input, ''))![1]!
}

/** Grey is about us, never about the code. It always names the cause, the effect and one action. */
export function renderNotReviewed(input: NotReviewed, label: string): string {
  const { state, files, plan, resets, runUrl } = input
  const commit = commitLink(input.repository, input.headSha)
  const again = (text: string) => runUrl ? `[${text}](${runUrl})` : text
  const forCommit = commit ? `To get a review of ${commit}, ` : 'To get a review, '
  const found = lastFound(input.last)
  const effect = [
    input.effect ?? (input.blocks
      // A problem that is still open always holds the merge, so the other text has nothing to say about one.
      ? `The review check fails until a review finishes.${found && ` The last review found ${found} to fix.`}`
      : `This${state === 'declined' ? '' : ' review'} will not block your merge.`),
    input.autoMergeMayBeOn && MAY_MERGE,
  ].filter(Boolean).join(' ')
  const lines = {
    reviewing: [
      'Reviewing now.',
      `${files ? `Reading ${plural(files, 'changed file')}` : 'Reading the change'}${commit ? ` at ${commit}` : ''}. This comment updates when the review ends.`,
      found && `The last review found ${found} to fix.`,
    ],
    waiting: [
      'Not reviewed yet. The machine that runs reviews here is offline.',
      effect,
      `${forCommit}start ${input.program ?? 'Pulldemon'} on that machine. Then ${again('run it again')}.`,
    ],
    busy: ['Not reviewed yet. The machine that runs reviews here is busy.', effect, `${forCommit}${again('run it again')} later.`],
    spent: ['Not reviewed yet. The reviews for today are used up.', effect, `${forCommit}${again('run it again')} tomorrow.`],
    kept: ['Not reviewed yet. The last reviews of today are kept for changes with fewer reviews.', effect, `${forCommit}${again('run it again')}. A person who asks goes first.`],
    paused: ['Not reviewed yet. Reviews are paused here.', effect, `${forCommit}turn reviews on. Then ${again('run it again')}.`],
    limit: [
      `Not reviewed. The ${plan ? `${plan} plan` : 'plan'} that runs reviews here reached its limit.`,
      `${resets ? `The limit resets on ${resets}.` : 'The time of the reset is not known.'} ${effect}`,
      `${forCommit}${again('run it again')} after the reset.`,
    ],
    unposted: ['Please read this review in the logs. GitHub did not take its comment.', effect, `${runUrl ? `The [logs](${runUrl}) have` : 'The logs have'} all of it.`],
    skipped: ['Not reviewed. Nobody needs this review any more.', [input.cause && sentence(input.cause), effect].filter(Boolean).join(' ')],
    declined: input.skippedFor === 'docs'
      ? [
          'Not reviewed. Only documentation changed.',
          `Nobody reviewed ${commit || 'this commit'}. ${effect}`,
          `To get a review, ${runUrl ? again('run it again') : 'run the check `pulld / review` again'}.`,
        ]
      : [
          'Not reviewed. The author asked for no review.',
          [`Nobody reviewed ${commit || 'this commit'}.`, input.reason && `The author wrote: "${sentence(input.reason)}"`, effect].filter(Boolean).join(' '),
          `To get a review, remove the \`[skip review]\` line from the description${runUrl ? ` and [run it again](${runUrl})` : ''}.`,
        ],
    failed: input.remedy
      ? [
          'Not reviewed. The review could not start.',
          `This is not a fault in your code. ${effect}`,
          `${sentence(input.remedy)} Then ${again('run it again')}.`,
        ]
      : [
          'Not reviewed. The review stopped before it finished.',
          `${input.cause ? `${sentence(input.cause)} This is not a fault in your code.` : 'This is a fault in the review, not in your code.'} ${effect}`,
          `${again('Run it again')}${resets ? ` after ${resets}` : ''}.${runUrl ? ` If it stops again, the [logs](${runUrl}) show the cause.` : ''}`,
        ],
  }[state]
  return [`${state === 'unposted' ? DOTS.yellow : '⚪'} **${lines[0]}**`, ...lines.slice(1), label].filter(Boolean).join('\n\n')
}

const AGENTS: Record<string, string> = { agy: 'Antigravity', claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }

/** `claude` with `claude-opus-5-5` is "Claude Opus 5.5". People know the name, not the id. */
export function agentName(backend: string | undefined, model?: string): string | undefined {
  if (!backend || backend === 'http')
    return model
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:$|-|\[)/.exec(model ?? '')
  if (backend === 'claude' && claude)
    return `Claude ${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  return AGENTS[backend] ?? backend
}
