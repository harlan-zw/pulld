import type { ReportedFinding, ReviewReport } from './render.ts'
import { plural } from '../review-format.ts'
import { describeCoverage, reviewHeadline, reviewOutcome, stillThere } from './render.ts'

export interface TerminalReview {
  report: ReviewReport
  /** What was reviewed. A person's own edits have no commit. */
  target: { kind: 'edits' } | { kind: 'branch', base: string } | { kind: 'pull request', number: number }
  /** A code file changed, and no test file did. */
  noTest?: boolean
  posted?: { url: string, updated: boolean }
  color?: boolean
}

const WIDTH = 76
const COLORS = { clear: 32, look: 33, partial: 33, problems: 31 } as const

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

function wrap(text: string, indent = '', first = indent): string {
  const lines: string[] = []
  let line = first
  for (const word of plain(text).split(/\s+/)) {
    if (line.trim() && line.length + word.length >= WIDTH) {
      lines.push(line.trimEnd())
      line = indent
    }
    line += `${word} `
  }
  return [...lines, line.trimEnd()].join('\n')
}

function place(finding: Pick<ReportedFinding, 'path' | 'line'>): string {
  return finding.path ? `${plain(finding.path)}${finding.line ? `:${finding.line}` : ''}` : ''
}

function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text : `${text.trim()}.`
}

function problemLines(finding: ReportedFinding, number: string): string {
  const at = place(finding)
  return [
    ...(at ? [`  ${number}${at}`] : []),
    ...(finding.quote ? [`    ${finding.quote.replaceAll(/\p{Cc}+/gu, ' ').trim().slice(0, WIDTH)}`] : []),
    ...(at ? [''] : []),
    wrap(sentence(finding.summary), '  ', at ? '  ' : `  ${number}`),
    wrap(sentence(finding.proof), '  '),
    ...(finding.fix ? ['', wrap(`Fix: ${sentence(finding.fix)}`, '  ')] : []),
    ...(finding.unconfirmed ? ['', wrap('The reviewer could not tell if this is fixed.', '  ')] : []),
  ].join('\n')
}

export function renderTerminalReview({ report, target, noTest, posted, color }: TerminalReview): string {
  const outcome = reviewOutcome(report)
  const pullRequest = target.kind === 'pull request'
  const again = `npx pulldemon review${pullRequest ? ` --pr ${target.number}${posted ? ' --post' : ''}` : ''}`
  const headline = plain(reviewHeadline(report))
    .replace(/before you merge\.$/, pullRequest ? 'before you merge.' : 'before you push.')
    .replace(/^Please read \S+ yourself\./, `Please read ${report.read ? place(report.read) : ''} yourself.`)
  const optional = outcome === 'problems' ? [...report.possible, ...report.notes] : report.notes
  const earlier = (report.earlier ?? []).filter(problem => problem.state !== 'fixed' || problem.commit === report.headSha)
  const where = {
    'edits': () => undefined,
    'branch': () => target.kind === 'branch' ? ` since ${plain(target.base)}` : '',
    'pull request': () => pullRequest ? ` in pull request #${target.number}${report.headSha ? ` at ${report.headSha.slice(0, 7)}` : ''}` : '',
  }[target.kind]()

  return `${[
    color ? `\u001B[1;${COLORS[outcome]}m${headline}\u001B[0m` : headline,
    ...report.problems.map((finding, index) => problemLines(finding, report.problems.length > 1 ? `${index + 1}. ` : '')),
    outcome === 'look' && report.doubt && wrap(sentence(report.doubt)),
    ...(outcome === 'problems' ? [] : report.possible.map(finding => `${problemLines(finding, '')}\n\n  The reviewer could not confirm this.`)),
    outcome !== 'problems' && report.read && wrap(outcome === 'look' && !report.doubt && report.possible.length === 0 && stillThere(report).length === 0 ? report.read.reason : `Please also read ${place(report.read)}. ${report.read.reason}`),
    (report.followed ?? []).length > 0 && [...stillThere(report), ...(report.followed ?? []).filter(problem => problem.state !== 'still there')]
      .map(problem => wrap(`${{ 'gone': 'Gone', 'still there': 'Still there', 'cannot tell': 'Cannot tell' }[problem.state]}: ${sentence(problem.problem)} ${problem.author}, ${place(problem)}`, '    ', '  '))
      .join('\n'),
    report.moved && wrap(sentence(report.moved)),
    earlier.length > 0 && earlier.map(problem => wrap(`${{ 'open': 'Still open', 'fixed': 'Fixed', 'not raised': 'Not raised again', 'not checked': 'Not checked on this commit' }[problem.state]}: ${sentence(problem.summary)}`, '  ')).join('\n'),
    optional.length > 0 && [`${plural(optional.length, 'optional note')}:`, ...optional.map(finding => wrap(`${place(finding) ? `${place(finding)} ` : ''}${sentence(finding.summary)}`, '    ', '  '))].join('\n'),
    [
      noTest && 'You changed code but no test file.',
      wrap(describeCoverage(report, where)),
      outcome === 'problems' && `Next: fix ${report.problems.length === 1 ? 'it' : 'them'}, then run ${again} again.`,
      posted && `${posted.updated ? 'Your comment on GitHub is up to date' : 'Posted to GitHub'}: ${posted.url}`,
    ].filter(Boolean).join('\n'),
  ].filter(Boolean).join('\n\n')}\n`
}
