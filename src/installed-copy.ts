import type { Result, TaskFailure } from './types.ts'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { findProjects, isInSameProject, realPlace } from './machine-folders.ts'
import { findProgram } from './sandbox.ts'
import { err, ok } from './types.ts'

/** The folders in which npx, pnpm dlx, bunx and yarn dlx keep a copy for one run. */
const TEMPORARY = /[\\/](?:_npx[\\/]|dlx[\\/]|dlx-|bunx-)/

export interface InstalledCopyOptions {
  /** The file of Pulldemon that the service would start. */
  program: string
  /** The Node.js that would start it. */
  node?: string
  /** The command that works after the installation. */
  command: string
  env?: NodeJS.ProcessEnv
  /** True when the person chose their own clone of Pulldemon. Set it only for a command that has this option. */
  fromSource?: boolean
  /** Where the person stands. A global folder inside that repository changes with it too. */
  cwd?: string
}

export interface CopyProblem {
  file: string
  /** Read it after "This" or "That": "copy of Pulldemon is temporary, so …". */
  problem: string
  remedy: string
}

const IN_PROJECT = 'belongs to a project, so a background service would change with it.'

/**
 * Finds out whose file this is. An installer such as nvm or Homebrew can be a Git clone too, and npm keeps
 * global packages in its `lib` folder. The person never stands in such a clone, but can stand in a project
 * that has a global folder of its own.
 */
function locate(file: string, env: NodeJS.ProcessEnv, cwd: string | undefined): { inProject: boolean, isPackage: boolean, isGlobal: boolean, isHere: boolean } {
  const owner = /^(.*?)[\\/]node_modules[\\/]/.exec(file)?.[1]
  const isGlobal = owner !== undefined && basename(owner) === 'lib' && !existsSync(join(owner, 'package.json'))
  const isHere = cwd !== undefined && isInSameProject(dirname(file), cwd, env)
  return { inProject: isHere || (!isGlobal && findProjects(dirname(file), env).length > 0), isPackage: owner !== undefined, isGlobal, isHere }
}

/**
 * A background service starts the same files for months, so it needs files that stay and that only the
 * person changes. A file in a Git repository changes with each branch.
 */
export function findCopyProblem({ program, node, command, env = process.env, fromSource, cwd }: InstalledCopyOptions): CopyProblem | undefined {
  // Node.js can come from an installer that is a Git clone, so another repository counts only with a package.
  const nodePlace = node === undefined ? undefined : locate(realPlace(node), env, cwd)
  const nodeProblem = node !== undefined && nodePlace?.inProject && (nodePlace.isPackage || nodePlace.isHere)
    ? { file: node, problem: `Node.js ${IN_PROJECT}`, remedy: `Install Node.js for your user account${nodePlace.isPackage ? ', then try again:' : '. Then open a new terminal in your home folder and run:'}\n  ${command}` }
    : undefined

  const file = realPlace(program)
  const isTemporary = TEMPORARY.test(program) || TEMPORARY.test(file)
  const { inProject, isPackage, isGlobal } = locate(file, env, cwd)
  const canChoose = !isTemporary && !isPackage && fromSource !== undefined
  if (!isTemporary && (!inProject || (canChoose && fromSource)))
    return nodeProblem
  return {
    file: program,
    problem: `copy of Pulldemon ${isTemporary ? 'is temporary, so a background service would lose it.' : IN_PROJECT}`,
    // In the same terminal, `npm install --global` would use the folder of the project again.
    remedy: `${inProject && isGlobal ? 'Open a new terminal in your home folder, then run:' : 'Install it, then try again:'}\n  npm install --global pulldemon\n  ${command}${canChoose ? '\n\nTo run the service from your own clone of Pulldemon, add --from-source.' : ''}`,
  }
}

/** Every command that installs or runs a background service asks here. */
export function checkInstalledCopy(options: InstalledCopyOptions): Result<undefined, TaskFailure> {
  const found = findCopyProblem(options)
  return found === undefined
    ? ok(undefined)
    : err({ _tag: 'Configuration', message: `This ${found.problem}\n\n${found.remedy}` })
}

export interface OwnCommands {
  /** What a person types to start Pulldemon again. */
  pulldemon: string
  /** The commands that set up the background service, one per line. */
  installService: (options?: string) => string[]
}

/** npx leaves no `pulldemon` command behind, so a hint asks here which one works. `program` is our own file. */
export function describeOwnCommands(program: string, env: NodeJS.ProcessEnv): OwnCommands {
  const service = 'pulldemon service install'
  const found = findProgram('pulldemon', env.PATH)
  // A package manager adds its own folder to PATH only while it runs.
  const isInstalled = found !== undefined
    && !/[\\/]node_modules[\\/]\.bin[\\/]/.test(found)
    && findCopyProblem({ program, command: service, env }) === undefined
  return {
    pulldemon: isInstalled ? 'pulldemon' : 'npx pulldemon',
    installService: (options = '') => [...(isInstalled ? [] : ['npm install --global pulldemon']), `${service}${options}`],
  }
}
