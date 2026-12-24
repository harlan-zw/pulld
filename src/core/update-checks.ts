import type { CleanResult, ReportedChecks } from './render.ts'
import { CHECKS_COVERAGE_SPOT, CHECKS_RUNNING, CHECKS_UNFINISHED, checksHeadline, describeFailedCheck } from './render.ts'
import { formatResultMarker, readResultMarker } from './result.ts'

const HEADLINE_SPOT = /<!-- pulld:checks:(found|important|new|left):(\d+) -->$/

/**
 * Finds the places in a comment that wait for the checks. The hidden result decides, never the words.
 * Returns undefined when the text there is not ours any more.
 */
function findWaiting(body: string) {
  const stored = readResultMarker(body)
  const lines = body.split('\n')
  const marker = lines.findIndex(line => line.startsWith('<!-- pulld:result:'))
  const coverage = lines.findIndex(line => line.includes(CHECKS_COVERAGE_SPOT))
  if (stored?.checks !== 'running' || marker < 0 || coverage < 0)
    return
  const [read = '', after = ''] = lines[coverage]!.split(CHECKS_COVERAGE_SPOT)
  if (!['', ` ${CHECKS_RUNNING}`, ` ${CHECKS_UNFINISHED}`].includes(after))
    return
  const first = lines.findIndex(line => HEADLINE_SPOT.test(line))
  if (first < 0)
    return { stored, lines, marker, coverage, read }
  const [spot, kind, notes] = HEADLINE_SPOT.exec(lines[first]!)!
  const result: CleanResult = { kind: kind as CleanResult['kind'], notes: Number(notes) }
  const ours = (['running', 'unfinished'] as const).map(state => `🟡 **${checksHeadline(result, state)}**${spot}`)
  return ours.includes(lines[first]!) ? { stored, lines, marker, coverage, read, headline: { at: first, spot, result } } : undefined
}

/**
 * Writes the result of the checks into a comment that still waited for them. No reviewer runs again.
 * Returns undefined when nothing changes. The stored result stays as it is, so this can never make a review ready.
 */
export function updateChecks(body: string, checks: ReportedChecks): string | undefined {
  const waiting = findWaiting(body)
  if (!waiting || checks.state === 'running')
    return
  const { stored, lines, marker, coverage, read, headline } = waiting
  lines[coverage] = `${read}${checks.state === 'passed' ? ' Checks passed.' : ''}`
  if (headline)
    lines[headline.at] = `${checks.state === 'passed' ? '🟢' : '🟡'} **${checksHeadline(headline.result, checks.state)}**`
  lines[marker] = formatResultMarker({ ...stored, checks: checks.state })
  const failed = describeFailedCheck(checks)
  if (failed) {
    // The coverage ends its paragraph. The failed check goes above that paragraph.
    const start = lines.lastIndexOf('', coverage) + 1
    lines.splice(start, 0, failed, '')
  }
  return lines.join('\n')
}

/** Says what stays true when this run cannot wait any longer. A later run can still write the result. */
export function stopWaiting(body: string): string | undefined {
  const waiting = findWaiting(body)
  if (!waiting)
    return
  const { lines, coverage, read, headline } = waiting
  lines[coverage] = `${read}${CHECKS_COVERAGE_SPOT} ${CHECKS_UNFINISHED}`
  if (headline)
    lines[headline.at] = `🟡 **${checksHeadline(headline.result, 'unfinished')}**${headline.spot}`
  const left = lines.join('\n')
  return left === body ? undefined : left
}
