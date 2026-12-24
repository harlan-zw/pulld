import type { FollowedProblem } from './follow.ts'
import type { ReportedFinding, ReviewReport } from './render.ts'
import { describeLostBlockers, describeSkippedSecurityCheck, MIXED_UP_LINE, plural } from '../review-format.ts'
import { plainText } from '../terminal-text.ts'
import { describeCoverage, describeEarlier, describeFailedCheck, describeLostAnswer, describeMissing, describeOptionalChecks, FOLLOW_FAILED, noteText, reviewColor, reviewHeadline, reviewOutcome, stillThere, whyPossible } from './render.ts'

export interface TerminalReview {
  report: ReviewReport
  /** What was reviewed. A person's own edits have no commit. */
  target: { kind: 'edits' } | { kind: 'branch', base: string } | { kind: 'pull request', number: number }
  /** A code file changed, and no test file did. */
  noTest?: boolean
  /** How to get a version that knows the last words of the reviewer. A command after "run:" gets a line of its own. */
  updateHint?: string
  /** The agent ran its own review command, not our prompt. */
  ownReview?: boolean
  posted?: { url: string, updated: boolean }
  /** The words of a key holder. */
  footer?: string
  color?: boolean
  /** Columns of the window. */
  width?: number
}

/** Longer lines are hard to read, even in a wide window. */
const MAX_WIDTH = 76
const COLORS = { green: 32, yellow: 33, red: 31 } as const

/** Markdown reads badly in a terminal. Control characters can move the cursor or hide text. */
function plain(text: string): string {
  return text
    .replaceAll(/\[`?([^\]`]+)`?\]\([^)]*\)/g, '$1')
    .replaceAll('​', '')
    .replaceAll(/\p{Cc}+/gu, ' ')
    .replaceAll(/\*\*([^*]+)\*\*/g, '$1')
    .replaceAll(/`([^`]+)`/g, '$1')
    .trim()
}

type Wrap = (text: string, indent?: string, first?: string) => string

function wrapAt(width: number): Wrap {
  return (text, indent = '', first = indent) => {
    const lines: string[] = []
    let line = first
    for (const word of plain(text).split(/\s+/)) {
      if (line.trim() && line.length + word.length > width) {
        lines.push(line.trimEnd())
        line = indent
      }
      line += `${word} `
    }
    return [...lines, line.trimEnd()].join('\n')
  }
}

function clip(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text
}

function place(finding: Pick<ReportedFinding, 'path' | 'line'>): string {
  return finding.path ? `${plain(finding.path)}${finding.line ? `:${finding.line}` : ''}` : ''
}

function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text : `${text.trim()}.`
}

function problemLines(finding: ReportedFinding, number: string, wrap: Wrap, width: number, headSha: string | undefined): string {
  const at = place(finding)
  const earlier = describeEarlier(finding, headSha?.slice(0, 7) ?? '')
  return [
    ...(at ? [`  ${number}${at}`] : []),
    ...(finding.quote ? [`    ${clip(finding.quote.replaceAll(/\p{Cc}+/gu, ' ').trim(), width - 4)}`] : []),
    ...(at ? [''] : []),
    wrap(sentence(finding.summary), '  ', at ? '  ' : `  ${number}`),
    wrap(sentence(finding.proof), '  '),
    ...(finding.fix ? ['', wrap(`Fix: ${sentence(finding.fix)}`, '  ')] : []),
    ...(earlier ? ['', wrap(earlier, '  ')] : []),
  ].join('\n')
}

const FOLLOWED = { 'gone': 'Fixed', 'still there': 'Still there', 'cannot tell': 'Cannot tell' } as const

/** The same order as our own problems: the place, what is wrong, and then who said so. */
function followedLines(problem: FollowedProblem, wrap: Wrap): string {
  return [
    `  ${place(problem)}`,
    wrap(`${FOLLOWED[problem.state]}: ${sentence(problem.problem)}`, '  '),
    wrap(`Raised by ${problem.author}.`, '  '),
  ].join('\n')
}

export function renderTerminalReview({ report, target, noTest, updateHint, ownReview, posted, footer, color, width: columns = MAX_WIDTH }: TerminalReview): string {
  const width = Math.max(30, Math.min(columns, MAX_WIDTH))
  const wrap = wrapAt(width)
  const outcome = reviewOutcome(report)
  const pullRequest = target.kind === 'pull request'
  const again = `npx pulldemon review${pullRequest ? ` --pr ${target.number}${posted ? ' --post' : ''}` : ''}`
  const headline = wrap(plain(reviewHeadline(report))
    .replace(/before you merge\.$/, pullRequest ? 'before you merge.' : 'before you push.')
    .replace(/^Please read \S+ yourself\./, `Please read ${report.read ? place(report.read) : ''} yourself.`))
  const optional = outcome === 'problems' ? [...report.possible, ...report.notes] : report.notes
  const earlier = (report.earlier ?? []).filter(problem => problem.state !== 'fixed' || problem.commit === report.headSha)
  const commit = report.headSha ? ` at ${report.headSha.slice(0, 7)}` : ''
  const what = target.kind === 'edits'
    ? 'your uncommitted changes'
    : target.kind === 'branch' ? `your changes since ${plain(target.base)}${commit}` : `pull request #${target.number}${commit}`

  const [update, command] = updateHint?.split(/(?<=run:) /) ?? []
  const text = plainText([
    report.leftOut && wrap(report.leftOut),
    ...report.problems.map((finding, index) => problemLines(finding, report.problems.length > 1 ? `${index + 1}. ` : '', wrap, width, report.headSha)),
    report.mixedUp && wrap(MIXED_UP_LINE),
    report.securityCheckSkipped && wrap(describeSkippedSecurityCheck(outcome === 'problems' ? 'blocked' : 'review')),
    (report.lostAnswer || report.unconfirmed) && [...describeLostAnswer(report).split('\n').map(line => wrap(line)), ...updateHint ? [wrap(update!), ...command ? [`  ${command}`] : []] : []].join('\n'),
    describeMissing(report) && wrap(describeMissing(report)),
    outcome === 'look' && report.doubt && wrap(sentence(report.doubt)),
    report.words && wrap(`The reviewer wrote: ${sentence(report.words)}`),
    report.lostBlockers && wrap(describeLostBlockers(report.lostBlockers)),
    ...(outcome === 'problems' ? [] : report.possible.map(finding => `${problemLines(finding, '', wrap, width, report.headSha)}\n\n  ${whyPossible(finding)}`)),
    outcome !== 'problems' && report.read && wrap(outcome === 'look' && !report.lostAnswer && !report.unconfirmed && !report.doubt && !report.words && report.possible.length === 0 && stillThere(report).length === 0 ? report.read.reason : `Please also read ${place(report.read)}. ${report.read.reason}`),
    ...[...stillThere(report), ...(report.followed ?? []).filter(problem => problem.state !== 'still there')].map(problem => followedLines(problem, wrap)),
    report.followFailed && FOLLOW_FAILED,
    report.checks?.state === 'failed' && `${wrap(describeFailedCheck(report.checks))}${report.checks.url ? `\n  ${report.checks.url}` : ''}`,
    describeOptionalChecks(report.checks) && wrap(describeOptionalChecks(report.checks)),
    report.moved && wrap(sentence(report.moved)),
    earlier.length > 0 && earlier.map(problem => wrap(`${{ 'open': 'Still open', 'fixed': 'Fixed', 'not raised': 'Not raised again', 'not checked': 'Not checked on this commit' }[problem.state]}: ${sentence(problem.summary)}${problem.state === 'fixed' && problem.path && problem.proofLine ? ` See ${place({ ...problem, line: problem.proofLine })}.` : ''}`, '  ', '')).join('\n'),
    optional.length > 0 && [`${plural(optional.length, 'optional note')}:`, ...optional.map(finding => wrap(`${place(finding) ? `${place(finding)} ` : ''}${noteText(finding)}`, '    ', '  '))].join('\n'),
    [
      noTest && 'You changed code but no test file.',
      wrap(describeCoverage(report, what)),
      ownReview && wrap('Reviewed with Claude Code\'s own /code-review.'),
      outcome === 'problems' && `Next: fix ${report.problems.length === 1 ? 'it' : 'them'}, then review again:\n  ${again}`,
      posted && `${posted.updated ? 'Your comment on GitHub is up to date' : 'Posted to GitHub'}:\n  ${posted.url}`,
    ].filter(Boolean).join('\n'),
    footer && plain(footer.replaceAll(/<[^>]+>/g, '')),
  ].filter(Boolean).join('\n\n'))
  return `${color ? `\u001B[1;${COLORS[reviewColor(report)]}m${headline}\u001B[0m` : headline}\n\n${text}\n`
}
