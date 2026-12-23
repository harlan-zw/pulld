import type { Result, TaskFailure } from './types.ts'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { findProject, realPlace } from './machine-folders.ts'
import { err, ok } from './types.ts'

/** The folders in which npx, pnpm dlx, bunx and yarn dlx keep a copy for one run. */
const TEMPORARY = /[\\/](?:_npx[\\/]|dlx[\\/]|dlx-|bunx-)/

export interface InstalledCopyOptions {
  /** The file of Pulldemon that the service would start. */
  program: string
  /** The command that works after the installation. */
  command: string
  env?: NodeJS.ProcessEnv
  /** True when the person chose their own clone of Pulldemon. Set it only for a command that has this option. */
  fromSource?: boolean
}

export interface CopyProblem {
  /** What is wrong, without a subject: " is temporary, so …". */
  problem: string
  remedy: string
}

/**
 * A background service starts the same file for months, so it needs a copy that stays and that only the
 * person changes. A file in a Git repository changes with each branch.
 */
export function findCopyProblem({ program, command, env = process.env, fromSource }: InstalledCopyOptions): CopyProblem | undefined {
  const file = realPlace(program)
  const isTemporary = TEMPORARY.test(program) || TEMPORARY.test(file)
  const owner = /^(.*?)[\\/]node_modules[\\/]/.exec(file)?.[1]
  // An installer such as nvm or Homebrew can be a Git clone too. npm keeps global packages in its `lib` folder.
  const isGlobal = owner !== undefined && basename(owner) === 'lib' && !existsSync(join(owner, 'package.json'))
  if (!isTemporary && (isGlobal || findProject(dirname(file), env) === undefined))
    return undefined
  const canChoose = !isTemporary && owner === undefined && fromSource !== undefined
  if (canChoose && fromSource)
    return undefined
  return {
    problem: isTemporary
      ? ' is temporary, so a background service would lose it.'
      : ' belongs to a project, so a background service would change with it.',
    remedy: `Install it, then try again:\n  npm install --global pulldemon\n  ${command}${canChoose ? '\n\nTo run the service from your own clone of Pulldemon, add --from-source.' : ''}`,
  }
}

/** Every command that installs or runs a background service asks here. */
export function checkInstalledCopy(options: InstalledCopyOptions): Result<undefined, TaskFailure> {
  const found = findCopyProblem(options)
  return found === undefined
    ? ok(undefined)
    : err({ _tag: 'Configuration', message: `This copy of Pulldemon${found.problem}\n\n${found.remedy}` })
}
