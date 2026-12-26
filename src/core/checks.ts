import type { OptionalCheck, ReportedChecks } from './render.ts'

export interface CheckEvidence {
  checkRuns: readonly { name: string, status: string, conclusion: string | null, url?: string }[]
  commitStatuses: readonly { context: string, state: string, url?: string }[]
  optional?: readonly OptionalCheck[]
}

interface CheckRun { name: string, status: string, conclusion: string | null, url?: string, detailsUrl?: string }
interface CommitStatus { context: string, state: string, url?: string }

const OWN_CHECK = /^pulld \/ (?:review|repair|verify)$|(?:^| \/ )(?:pulld|fork-review|retarget-stack)$/i

export function isOwnCheck(name: string): boolean {
  return OWN_CHECK.test(name.trim())
}

/** The result of one check, as GitHub counts it for a merge. */
function readResult(conclusion: string): 'passed' | OptionalCheck['state'] {
  if (['success', 'neutral', 'skipped'].includes(conclusion))
    return 'passed'
  return ['', 'pending'].includes(conclusion) ? 'running' : 'failed'
}

/** Our own check or job is red after a review with a problem. That says nothing about the tests of the change. */
export function isOwnFailure({ name, status, conclusion }: Pick<CheckRun, 'name' | 'status' | 'conclusion'>): boolean {
  return isOwnCheck(name) && status === 'completed' && readResult(conclusion ?? '') === 'failed'
}

/**
 * Takes out red and unfinished checks that the repository calls optional, so that only the others count for a person.
 * A check that GitHub requires always counts. So does every check while nobody knows which ones GitHub requires.
 * Auto-merge must never use this.
 */
export function leaveOutOptional<Run extends CheckRun, Status extends CommitStatus>(
  { checkRuns, commitStatuses }: { checkRuns: readonly Run[], commitStatuses: readonly Status[] },
  names: readonly string[] | undefined,
  required: { _tag: 'Known', contexts: readonly string[] } | { _tag: 'Unknown' },
): { checkRuns: Run[], commitStatuses: Status[], optional: OptionalCheck[] } {
  const optional = new Map<string, OptionalCheck>()
  const counts = (rawName: string, conclusion: string, url: string | undefined): boolean => {
    const name = rawName.trim()
    const state = readResult(conclusion.trim().toLowerCase())
    if (state === 'passed' || !names?.includes(name) || required._tag === 'Unknown' || required.contexts.some(context => context.trim() === name))
      return true
    if (optional.get(name)?.state !== 'failed')
      optional.set(name, { name, state, ...(url ? { url } : {}) })
    return false
  }
  return {
    checkRuns: checkRuns.filter(run => counts(run.name, run.status.trim().toLowerCase() === 'completed' ? run.conclusion ?? '' : '', run.url ?? run.detailsUrl)),
    commitStatuses: commitStatuses.filter(status => counts(status.context, status.state, status.url)),
    optional: [...optional.values()],
  }
}

/** A cancelled or skipped-over run also stops a merge, but a real failure is what a person should open first. */
const REAL_FAILURES = new Set(['failure', 'timed_out', 'startup_failure', 'error'])

/**
 * What GitHub said about the checks, for a person.
 *
 * `status` is the careful answer for the merge rules. There, `pending` also means that no check exists,
 * or that a required one never reported. Only a check that is really unfinished "still runs".
 */
export function reportChecks(status: 'passing' | 'failing' | 'pending' | 'missing', evidence: CheckEvidence): ReportedChecks | undefined {
  const checks = reportCounted(status, evidence)
  return checks && evidence.optional?.length ? { ...checks, optional: evidence.optional } : checks
}

function reportCounted(status: Parameters<typeof reportChecks>[0], { checkRuns, commitStatuses }: CheckEvidence): ReportedChecks | undefined {
  // GitHub also lets a merge through when every check was skipped. Nothing ran then.
  if (status === 'passing')
    return checkRuns.some(run => run.conclusion === 'success') || commitStatuses.some(item => item.state === 'success') ? { state: 'passed' } : { state: 'skipped' }
  if (status === 'failing') {
    const results = [
      ...checkRuns.filter(run => run.status === 'completed').map(run => ({ name: run.name, result: run.conclusion ?? '', url: run.url })),
      ...commitStatuses.map(item => ({ name: item.context, result: item.state, url: item.url })),
    ]
    const failed = results.find(item => REAL_FAILURES.has(item.result))
      ?? results.find(item => !['success', 'neutral', 'skipped', 'pending'].includes(item.result))
    return { state: 'failed', ...(failed ? { name: failed.name } : {}), ...(failed?.url?.startsWith('https://') ? { url: failed.url } : {}) }
  }
  const running = checkRuns.some(run => run.status !== 'completed') || commitStatuses.some(item => item.state === 'pending')
  return running ? { state: 'running' } : undefined
}
