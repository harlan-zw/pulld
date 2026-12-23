import type { Result, TaskFailure } from './types.ts'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'
import { findProject } from './machine-folders.ts'
import { err, ok } from './types.ts'

/** The folders in which npx, pnpm dlx, bunx and yarn dlx keep a copy for one run. */
const TEMPORARY = /[\\/](?:_npx[\\/]|dlx[\\/]|dlx-|bunx-)/

export interface InstalledCopyOptions {
  /** The file of Pulldemon that the service would start. */
  program: string
  /** The command that works after the installation. */
  command: string
  env?: NodeJS.ProcessEnv
}

/** True for the packages of a Git repository. An installer can be a Git clone too, and npm then uses its `lib` folder. */
function belongsToProject(program: string, env: NodeJS.ProcessEnv): boolean {
  const owner = /^(.*?)[\\/]node_modules[\\/]/.exec(program)?.[1]
  if (!owner || (basename(owner) === 'lib' && !existsSync(join(owner, 'package.json'))))
    return false
  return findProject(owner, env) !== undefined
}

/**
 * A background service starts the same file for months, so it needs a copy that stays and that only the
 * person changes. Every command that installs or runs a service asks here.
 */
export function checkInstalledCopy({ program, command, env = process.env }: InstalledCopyOptions): Result<undefined, TaskFailure> {
  const problem = TEMPORARY.test(program)
    ? 'This copy of Pulldemon is temporary, so a background service would lose it.'
    : belongsToProject(program, env)
      ? 'This copy of Pulldemon belongs to a project, so a background service would change with it.'
      : undefined
  return problem === undefined
    ? ok(undefined)
    : err({ _tag: 'Configuration', message: `${problem}\n\nInstall it, then try again:\n  npm install --global pulldemon\n  ${command}` })
}
