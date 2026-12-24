import type { CopyPlace } from './installed-copy.ts'
import { TEMPORARY_NPX } from './installed-copy.ts'

/** The build puts the day of its commit here. The source has none. */
declare const PULLDEMON_RELEASED_AT: string | undefined

export interface OwnRelease {
  version: string
  /** A day, such as 2026-12-24. */
  releasedAt?: string
}

export const RELEASED_AT = typeof PULLDEMON_RELEASED_AT === 'undefined' ? undefined : PULLDEMON_RELEASED_AT

const UPDATE_AFTER_MS = 30 * 24 * 60 * 60 * 1000

function describeRelease({ version, releasedAt }: OwnRelease): string {
  return releasedAt === undefined
    ? version
    : `${version} from ${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(releasedAt))}`
}

/** The version and the copy that runs, for `doctor`. It makes no judgement. */
export function describeOwnCopy(release: OwnRelease, { kind, folder }: CopyPlace): string {
  const place = {
    global: 'This is the copy that you installed',
    temporary: TEMPORARY_NPX.test(folder) ? 'npx downloaded this copy' : 'A package manager downloaded this copy for one run',
    project: 'This copy belongs to a project',
    clone: 'This is a clone',
    folder: 'This copy has its own folder',
  }[kind]
  return `${describeRelease(release)}. ${place}: ${folder}.`
}

/**
 * npx starts an installed copy before it looks for a newer one, and a person does not see that. We send no
 * question about it, so this knows only the age of the copy, not whether a newer one exists.
 */
export function explainInstalledCopy(release: OwnRelease, { kind }: CopyPlace, env: NodeJS.ProcessEnv, now: number): string | undefined {
  const isOld = release.releasedAt !== undefined && now - Date.parse(release.releasedAt) > UPDATE_AFTER_MS
  return isOld && kind === 'global' && env.npm_lifecycle_event === 'npx'
    ? `npx started the copy that you installed, ${describeRelease(release)}. To update it, run: npm install --global pulldemon@latest`
    : undefined
}
