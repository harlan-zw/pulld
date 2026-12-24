import type { ReportedChecks } from './render.ts'

export interface CheckEvidence {
  checkRuns: readonly { name: string, status: string, conclusion: string | null, url?: string }[]
  commitStatuses: readonly { context: string, state: string, url?: string }[]
}

/** A cancelled or skipped-over run also stops a merge, but a real failure is what a person should open first. */
const REAL_FAILURES = new Set(['failure', 'timed_out', 'startup_failure', 'error'])

/**
 * What GitHub said about the checks, for a person.
 *
 * `status` is the careful answer for the merge rules. There, `pending` also means that no check exists,
 * or that a required one never reported. Only a check that is really unfinished "still runs".
 */
export function reportChecks(status: 'passing' | 'failing' | 'pending' | 'missing', { checkRuns, commitStatuses }: CheckEvidence): ReportedChecks | undefined {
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
