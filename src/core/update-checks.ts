import type { CleanResult, ReportedChecks } from './render.ts'
import { CHECKS_COVERAGE_SPOT, CHECKS_RUNNING, CHECKS_UNFINISHED, checksHeadline, describeFailedCheck, describeOptionalChecks, OPTIONAL_CHECKS_SPOT } from './render.ts'
import { formatResultMarker, readResultMarker, rememberChecks } from './result.ts'

const HEADLINE_SPOT = /<!-- pulld:checks:(found|important|new|left):(\d+)(:smaller)? -->$/

const FAILED_LINE = /^(?:\[`[^`]*`\]\([^)]*\)|\[A check\]\([^)]*\)|`[^`]*`|A check) failed on this commit\.$/

/**
 * Finds the places in a comment that wait for the checks. A failed one can run again and pass. The hidden result decides, never the words.
 * Returns undefined when the text there is not ours any more.
 */
function findWaiting(body: string) {
  const stored = readResultMarker(body)
  const lines = body.split('\n')
  const marker = lines.findIndex(line => line.startsWith('<!-- pulld:result:'))
  const coverage = lines.findIndex(line => line.includes(CHECKS_COVERAGE_SPOT))
  if (!stored || stored.checks === 'passed' || marker < 0 || coverage < 0)
    return
  const [read = '', after = ''] = lines[coverage]!.split(CHECKS_COVERAGE_SPOT)
  if (!['', ` ${CHECKS_RUNNING}`, ` ${CHECKS_UNFINISHED}`, ' Tests not run.', ' We could not read your checks.'].includes(after))
    return
  const first = lines.findIndex(line => HEADLINE_SPOT.test(line))
  if (first < 0)
    return { stored, lines, marker, coverage, read }
  const [spot, kind, notes, smaller] = HEADLINE_SPOT.exec(lines[first]!)!
  const result: CleanResult = { kind: kind as CleanResult['kind'], notes: Number(notes), ...(smaller ? { smaller: true } : {}) }
  const ours = (['running', 'unfinished', 'none', 'unread', 'failed'] as const).map(state => `🟡 **${checksHeadline(result, state)}**${spot}`)
  return ours.includes(lines[first]!) ? { stored, lines, marker, coverage, read, headline: { at: first, spot, result } } : undefined
}

/** The checks can still change what this comment says. */
export function waitsForChecks(body: string): boolean {
  return findWaiting(body) !== undefined
}

/**
 * Writes the result of the checks into a comment that still waited for them. No reviewer runs again.
 * Returns undefined when nothing changes. The stored result stays as it is, so this can never make a review ready.
 */
export function updateChecks(body: string, checks: ReportedChecks): string | undefined {
  const waiting = findWaiting(body)
  if (!waiting || !['passed', 'skipped', 'failed'].includes(checks.state))
    return
  const { stored, lines, marker, read, headline } = waiting
  const old = lines.findIndex(line => FAILED_LINE.test(line))
  if (stored.checks === 'failed' && old >= 0 && old < waiting.coverage)
    lines.splice(old, 2)
  const optional = lines.findIndex(line => line.endsWith(OPTIONAL_CHECKS_SPOT))
  if (optional >= 0)
    lines.splice(optional, 2)
  const coverage = lines.findIndex(line => line.includes(CHECKS_COVERAGE_SPOT))
  lines[coverage] = `${read}${checks.state === 'failed' ? CHECKS_COVERAGE_SPOT : ''}${checks.state === 'passed' ? ' Checks passed.' : checks.state === 'skipped' ? ' Tests not run.' : ''}`
  if (headline)
    lines[headline.at] = `${checks.state === 'failed' ? '🟡' : '🟢'} **${checksHeadline(headline.result, checks.state)}**${checks.state === 'failed' ? headline.spot : ''}`
  const { checks: _checks, ...result } = stored
  lines[marker] = formatResultMarker({ ...result, ...rememberChecks(checks.state) })
  // The coverage ends its paragraph. The checks that did not pass go above that paragraph.
  const start = lines.lastIndexOf('', coverage) + 1
  const notPassed = [describeFailedCheck(checks), checks.optional?.length && `${describeOptionalChecks(checks)}${OPTIONAL_CHECKS_SPOT}`].filter(Boolean) as string[]
  lines.splice(start, 0, ...notPassed.flatMap(line => [line, '']))
  const written = lines.join('\n')
  return written === body ? undefined : written
}

/** Says what stays true when this run cannot wait any longer. A later run can still write the result. */
export function stopWaiting(body: string): string | undefined {
  const waiting = findWaiting(body)
  // Without any check, the text says that already.
  if (waiting?.stored.checks !== 'running')
    return
  const { lines, coverage, read, headline } = waiting
  lines[coverage] = `${read}${CHECKS_COVERAGE_SPOT} ${CHECKS_UNFINISHED}`
  if (headline)
    lines[headline.at] = `🟡 **${checksHeadline(headline.result, 'unfinished')}**${headline.spot}`
  const left = lines.join('\n')
  return left === body ? undefined : left
}
