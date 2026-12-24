import type { Result, TaskFailure } from './types.ts'
import { accessSync, constants, existsSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import process from 'node:process'
import { findHome, findProjects, isInSameProject, realPlace, withParents } from './machine-folders.ts'
import { findProgram } from './sandbox.ts'
import { err, ok } from './types.ts'

/** The folders in which npx, pnpm dlx, bunx and yarn dlx keep a copy for one run. */
const TEMPORARY = /[\\/](?:_npx[\\/]|dlx[\\/]|dlx-|bunx-)/
export const TEMPORARY_NPX = /[\\/]_npx[\\/]/
/** The folders in which Yarn, pnpm and Bun keep global packages. They have a package.json, like a project. */
const GLOBAL_FOLDER = /[\\/](?:yarn[\\/]global$|\.bun[\\/]install[\\/]global$|pnpm[\\/](?:global|store)[\\/])/
const SHARED_STORE = /[\\/][^\\/]*store[\\/]v\d+[\\/]links[\\/]/
/** The link that pnpm 11 and later keep for each global installation. The key in its name stays the same. */
const GLOBAL_LINK = /^(.*[\\/]global[\\/]v\d+)[\\/][0-9a-f]{64}[\\/]node_modules[\\/]pulldemon[\\/]/
/** pnpm gives each version its own folder. An update makes a new one, and the old one stays for a while. */
const ONE_VERSION = /[\\/](?:[^\\/]*store[\\/]v\d+[\\/]links|global[\\/]\d+[\\/]\.pnpm|global[\\/]v\d+[\\/][0-9a-f]+-[0-9a-f]+-[0-9a-f]+)[\\/]/

export interface InstalledCopyOptions {
  /** The file of Pulldemon that the service would start. */
  program: string
  /** The path that the person started. A package store can hide the project behind it. */
  startedFrom?: string
  /** The Node.js that would start it. */
  node?: string
  /** The command that works after the installation. */
  command: string
  env?: NodeJS.ProcessEnv
  /** True when the person chose their own clone of Pulldemon. Set it only for a command that has this option. */
  fromSource?: boolean
  /** Where the person stands. Even the folder of an installer is a project for a person who works in it. */
  cwd?: string
}

export interface CopyProblem {
  /**
   * `project` changes with each branch, so such a service does not start. A temporary copy works until its
   * folder is cleaned. `project-tools` is a global folder or a Node.js inside a repository, which Git seldom tracks.
   */
  kind: 'temporary' | 'project' | 'project-tools'
  file: string
  /** Read it after "This" or "That": "copy of Pulldemon is temporary, so …". */
  problem: string
  remedy: string
}

const IN_PROJECT = 'belongs to a project, so a background service would change with it.'
/** The step for a person's own clone, with the same options. `command` starts with "pulldemon". */
export const explainFromSource = (command: string): string => `To run the service from your own clone of Pulldemon, run this inside it:\n  node bin/pulld.mjs ${command.slice('pulldemon '.length)} --from-source`

/** Files that only the clone of an installer has at its top: nvm, Homebrew, asdf and nodenv. */
const INSTALLER_FILES = ['nvm.sh', 'bin/brew', 'asdf.sh', 'bin/nodenv']

/** A person's own tools live in a hidden folder of the home folder, or in the clone of an installer. */
function isInstaller(repository: string, env: NodeJS.ProcessEnv): boolean {
  return /^\.(?!\.)/.test(relative(realPlace(findHome(env)), repository)) || INSTALLER_FILES.some(file => existsSync(join(repository, file)))
}

interface Place {
  inProject: boolean
  isPackage: boolean
  /** npm keeps global packages in a folder named `lib`. A project can have one too, for example from nodeenv. */
  isGlobal: boolean
  /** True in a repository that is no installer, or in the one where the person stands. */
  isOwn: boolean
}

/** Finds out whose file this is. */
function locate(file: string, env: NodeJS.ProcessEnv, cwd: string | undefined): Place {
  const owner = /^(.*?)[\\/]node_modules[\\/]/.exec(file)?.[1]
  const place = owner ?? dirname(file)
  const isGlobal = owner !== undefined && (GLOBAL_FOLDER.test(owner) || (basename(owner) === 'lib' && !existsSync(join(owner, 'package.json'))))
  const projects = findProjects(place, env)
  const isOwn = projects.some(project => !isInstaller(project, env)) || (cwd !== undefined && isInSameProject(place, cwd, env))
  return { inProject: isOwn || (!isGlobal && projects.length > 0), isPackage: owner !== undefined, isGlobal, isOwn }
}

/**
 * pnpm 10 and 11 can start a dev dependency directly from the shared store. That path hides the project, so look
 * for the same file among the packages of the project where the person stands.
 */
function isDependencyHere(file: string, env: NodeJS.ProcessEnv, cwd: string | undefined): boolean {
  return cwd !== undefined && SHARED_STORE.test(file) && withParents(realPlace(cwd))
    .filter(folder => findProjects(folder, env).length > 0)
    .some(folder => realPlace(join(folder, 'node_modules/pulldemon/bin/pulld.mjs')) === file)
}

/** npm keeps global packages beside Node.js, and a system folder refuses them without more rights. */
function isGlobalFolderClosed(node: string | undefined): boolean {
  const folder = node === undefined ? undefined : join(dirname(dirname(node)), 'lib')
  if (folder === undefined || !existsSync(folder))
    return false
  try {
    accessSync(folder, constants.W_OK)
    return false
  }
  catch {
    return true
  }
}

/**
 * A background service starts the same files for months, so it needs files that stay and that only the
 * person changes. A file in a Git repository changes with each branch.
 */
export function findCopyProblem({ program, startedFrom, node, command, env = process.env, fromSource, cwd }: InstalledCopyOptions): CopyProblem | undefined {
  const file = realPlace(program)
  const names = [program, file, ...(startedFrom !== undefined && realPlace(startedFrom) === file ? [startedFrom] : [])]
  const place = locate(file, env, cwd)
  // A command in the folder of an installer is no package, so it says nothing about a project.
  const isStartedByProject = names.slice(2).map(name => locate(name, env, cwd)).some(started => started.inProject && started.isPackage)
    || (!names.some(name => GLOBAL_LINK.test(name)) && isDependencyHere(file, env, cwd))
  const inProject = place.inProject || isStartedByProject
  const canChoose = inProject && !place.isPackage && fromSource !== undefined
  const isFine = canChoose && fromSource ? true : !inProject && !names.some(name => TEMPORARY.test(name))
  const programProblem: CopyProblem | undefined = isFine
    ? undefined
    : {
        kind: !inProject ? 'temporary' : place.isGlobal && !isStartedByProject ? 'project-tools' : 'project',
        file: program,
        problem: `copy of Pulldemon ${inProject ? IN_PROJECT : 'is temporary, so a background service would lose it.'}`,
        remedy: [
          // In the same terminal, `npm install --global` would use the folder of the project again.
          `${place.inProject && place.isGlobal ? 'Open a new terminal in your home folder, then run:' : 'Install it, then try again:'}\n  npm install --global pulldemon\n  ${command}`,
          ...(isGlobalFolderClosed(node) ? [`If npm says EACCES, run these instead:\n  npm install --global --prefix ~/.local pulldemon\n  ~/.local/bin/${command}`] : []),
          ...(canChoose ? [explainFromSource(command)] : []),
        ].join('\n\n'),
      }

  // Node.js can come from an installer that is a Git clone, so there only a package counts.
  const nodePlace = node === undefined ? undefined : locate(realPlace(node), env, cwd)
  const isNodePackage = nodePlace?.isPackage === true && !nodePlace.isGlobal
  const nodeProblem: CopyProblem | undefined = node !== undefined && nodePlace?.inProject && (nodePlace.isPackage || nodePlace.isOwn)
    ? {
        kind: isNodePackage ? 'project' : 'project-tools',
        file: node,
        problem: `Node.js ${IN_PROJECT}`,
        remedy: `Install Node.js for your user account${isNodePackage ? ', then try again:' : '. Then open a new terminal in your home folder and run:'}\n  ${command}`,
      }
    : undefined
  return [programProblem, nodeProblem].find(found => found?.kind === 'project') ?? programProblem ?? nodeProblem
}

/**
 * The paths that always lead to the current version, each with the folder that holds the link. They come from
 * the package managers: pnpm 11 starts a program through its own link, pnpm 10 keeps one beside the versions,
 * and Homebrew documents `opt`.
 */
function listCurrentLinks(file: string, startedFrom: string | undefined): { link: string, holder: string }[] {
  const pnpm11 = GLOBAL_LINK.exec(startedFrom ?? '')
  const pnpm10 = /^(.*[\\/]global[\\/]\d+)[\\/]\.pnpm[\\/]/.exec(file)
  const homebrew = /^(.*)[\\/]Cellar[\\/](node(?:@\d+)?)[\\/][^\\/]+[\\/]bin[\\/]node$/.exec(file)
  return [
    ...(pnpm11 && startedFrom !== undefined ? [{ link: startedFrom, holder: pnpm11[1]! }] : []),
    ...(pnpm10 ? [{ link: join(pnpm10[1]!, 'node_modules/pulldemon/bin/pulld.mjs'), holder: join(pnpm10[1]!, 'node_modules') }] : []),
    ...(homebrew ? [{ link: join(homebrew[1]!, 'opt', homebrew[2]!, 'bin/node'), holder: join(homebrew[1]!, 'opt') }] : []),
  ]
}

function findCurrentLink(path: string, startedFrom: string | undefined, env: NodeJS.ProcessEnv): string {
  const file = realPlace(path)
  const known = findProjects(dirname(file), env)
  // A link in a repository that does not hold the file would let that repository choose what starts.
  return listCurrentLinks(file, startedFrom)
    .find(({ link, holder }) => existsSync(link) && realPlace(link) === file && findProjects(holder, env).every(project => known.includes(project)))
    ?.link ?? path
}

/** The files for a service, so that it follows an update. Ask `checkInstalledCopy` first, because this makes no decision. */
export function chooseServiceFiles({ program, node, startedFrom, env = process.env }: { program: string, node: string, startedFrom?: string, env?: NodeJS.ProcessEnv }): { program: string, node: string } {
  return { program: findCurrentLink(program, startedFrom, env), node: findCurrentLink(node, undefined, env) }
}

export interface ServiceFileProblem {
  /** `gone` and `project` do not start. The others still work. */
  kind: CopyProblem['kind'] | 'gone' | 'one-version'
  detail: string
  remedy: string
}

/** Looks at the two files of a service that is installed now. `repair` holds the commands that set it up again. */
export function findServiceFileProblem(options: InstalledCopyOptions & { node: string, repair: readonly string[], exists?: (path: string) => boolean }): ServiceFileProblem | undefined {
  const { program, node, repair, exists = existsSync } = options
  const starts = (file: string): string => `The background service starts ${file}.`
  const again = `Set up the service again:\n${repair.map(line => `  ${line}`).join('\n')}`
  const gone = [program, node].find(file => !exists(file))
  if (gone !== undefined)
    return { kind: 'gone', detail: `${starts(gone)} That file is gone.`, remedy: again }
  const found = findCopyProblem(options)
  if (found)
    return { kind: found.kind, detail: `${starts(found.file)} That ${found.problem}`, remedy: found.remedy }
  return ONE_VERSION.test(program)
    ? { kind: 'one-version', detail: `${starts(program)} That file belongs to one version, so an update of Pulldemon does not reach the service.`, remedy: again }
    : undefined
}

/** The text for a command that runs from this copy. */
export const explainCopyProblem = ({ problem, remedy }: CopyProblem): string => `This ${problem}\n\n${remedy}`

/** Every command that installs a background service asks here. */
export function checkInstalledCopy(options: InstalledCopyOptions): Result<undefined, TaskFailure> {
  const found = findCopyProblem(options)
  return found === undefined ? ok(undefined) : err({ _tag: 'Configuration', message: explainCopyProblem(found) })
}

export interface CopyPlace {
  kind: 'global' | 'temporary' | 'project' | 'clone' | 'folder'
  /** The folder of the package. */
  folder: string
}

/** Where a copy of Pulldemon lives. `program` is its file `bin/pulld.mjs`, and `startedFrom` is the path that the person started. */
export function describePlace(program: string, env: NodeJS.ProcessEnv, startedFrom?: string): CopyPlace {
  const file = realPlace(program)
  const started = startedFrom !== undefined && realPlace(startedFrom) === file ? locate(startedFrom, env, undefined) : undefined
  const { inProject, isPackage, isGlobal } = started?.inProject && started.isPackage ? started : locate(file, env, undefined)
  const kind = TEMPORARY.test(file)
    ? 'temporary'
    : inProject
      ? isPackage ? 'project' : 'clone'
      : isGlobal ? 'global' : 'folder'
  return { kind, folder: dirname(dirname(findCurrentLink(program, startedFrom, env))) }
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
