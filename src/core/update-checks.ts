import type { ReportedChecks } from './render.ts'
import { CHECKS_RUNNING, CHECKS_SPOTS, checksHeadline, describeFailedCheck } from './render.ts'
import { formatResultMarker, readResultMarker } from './result.ts'

/**
 * Writes the result of the checks into a comment that still waited for them. No reviewer runs again.
 *
 * The hidden result decides, never the words. It edits two marked places, and only when the text there is still ours.
 * Returns undefined when nothing changes. The stored result stays as it is, so this can never make a review ready.
 */
export function updateChecks(body: string, checks: ReportedChecks): string | undefined {
  const stored = readResultMarker(body)
  if (stored?.checks !== 'running' || checks.state === 'running')
    return

  const lines = body.split('\n')
  const marker = lines.findIndex(line => line.startsWith('<!-- pulld:result:'))
  const coverage = lines.findIndex(line => line.includes(CHECKS_SPOTS.coverage))
  if (marker < 0 || coverage < 0)
    return
  const [read, after] = lines[coverage]!.split(CHECKS_SPOTS.coverage)
  if (after !== '' && after !== ` ${CHECKS_RUNNING}`)
    return
  lines[coverage] = `${read}${checks.state === 'passed' ? ' Checks passed.' : ''}`

  for (const [spot, fixed] of [[CHECKS_SPOTS.found, false], [CHECKS_SPOTS.left, true]] as const) {
    const first = lines.findIndex(line => line.endsWith(spot))
    if (first < 0)
      continue
    if (lines[first] !== `🟡 **${checksHeadline(fixed, 'running')}**${spot}`)
      return
    lines[first] = `${checks.state === 'passed' ? '🟢' : '🟡'} **${checksHeadline(fixed, checks.state)}**`
  }

  lines[marker] = formatResultMarker({ ...stored, checks: checks.state })
  const failed = describeFailedCheck(checks)
  if (failed) {
    // The coverage ends its paragraph. The failed check goes above that paragraph.
    const start = lines.lastIndexOf('', coverage) + 1
    lines.splice(start, 0, failed, '')
  }
  return lines.join('\n')
}
