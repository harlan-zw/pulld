import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { readLocalChange } from './trust-facts.ts'

/** Programs that a person can miss when they are only in the project. */
const NAMED_PROGRAMS = ['claude', 'codex', 'opencode', 'agy', 'gh', 'git', 'node', 'bwrap']

const SYSTEM_PATH = '/usr/bin:/bin'

export function findHome(env: NodeJS.ProcessEnv): string {
  if (env.HOME)
    return env.HOME
  try {
    return homedir()
  }
  catch {
    // This user has no home folder.
    return '/'
  }
}

/** The home folder and each folder above it. */
const findHomeIds = (env: NodeJS.ProcessEnv): Set<string> => folderIds(withParents(realPlace(findHome(env))))

/** The folder itself and each folder above it. */
export function withParents(path: string): string[] {
  const parent = dirname(path)
  return parent === path ? [path] : [path, ...withParents(parent)]
}

/** One identity for a folder, whatever link, letter case or spelling leads to it. */
function folderId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true })
    return `${dev}:${ino}`
  }
  catch {
    // The folder does not exist, so nothing can be compared with it.
    return undefined
  }
}

function folderIds(paths: readonly string[]): Set<string> {
  return new Set(paths.map(folderId).filter(id => id !== undefined))
}

/** Follows links as far as the path exists. A missing folder can appear later, so it still needs a place. */
export function realPlace(path: string): string {
  try {
    return realpathSync(path)
  }
  catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPlace(parent), basename(path))
  }
}

/** A worktree and a submodule have a file named `.git`. Git ignores a folder of that name without HEAD. */
function isRepository(folder: string): boolean {
  if (existsSync(join(folder, '.git/HEAD')))
    return true
  try {
    return statSync(join(folder, '.git')).isFile()
  }
  catch {
    // There is nothing here, or this user cannot read it.
    return false
  }
}

/** The repositories around a folder, the nearest first. Git never tracks a `.git` entry, so this border is stable. */
function findRepositories(path: string): string[] {
  return withParents(path).filter(isRepository)
}

/** The main checkout of a worktree. Both are the same repository. */
function findMainCheckout(repository: string): string | undefined {
  try {
    const link = readFileSync(join(repository, '.git'), 'utf8')
    const gitDir = /^gitdir: (.+)$/m.exec(link)?.[1]
    const main = gitDir && /^(.*)[\\/]\.git[\\/]worktrees[\\/]/.exec(resolve(repository, gitDir))?.[1]
    return main || undefined
  }
  catch {
    // A normal checkout has a folder here, not a file.
    return undefined
  }
}

/**
 * The projects around a path: each repository with its main checkout, the nearest first. A submodule is part
 * of the repository above it. Some people keep their home folder in Git. It holds everything, so it does not count.
 */
export function findProjects(path: string, env: NodeJS.ProcessEnv): string[] {
  const repositories = findRepositories(realPlace(path))
  const homeIds = findHomeIds(env)
  return [...repositories, ...repositories.map(findMainCheckout).filter(main => main !== undefined)].filter((folder) => {
    const id = folderId(folder)
    return id !== undefined && !homeIds.has(id)
  })
}

export function isInSameProject(first: string, second: string, env: NodeJS.ProcessEnv): boolean {
  const ids = folderIds(findProjects(first, env))
  return [...folderIds(findProjects(second, env))].some(id => ids.has(id))
}

/**
 * Keeps only the machine's own folders on PATH, and returns the programs that are nowhere else.
 *
 * A package manager puts the folders of a project first on PATH, and Pulldemon needs the programs of the
 * machine. Call this once, before the program starts another one: every later start, agent and job reads
 * this environment.
 */
export function keepMachineFolders(env: NodeJS.ProcessEnv, cwd: string | undefined): string[] {
  if (env.PATH === undefined)
    return []
  const here = cwd === undefined ? undefined : realPlace(cwd)
  const aboveIds = folderIds(here === undefined ? [] : withParents(here))
  const projectIds = [...folderIds(here === undefined ? [] : findProjects(here, env))]
  // Yarn builds this folder from the dependencies of the project.
  const yarnId = env.BERRY_BIN_FOLDER ? folderId(env.BERRY_BIN_FOLDER) : undefined

  const isPackageFolder = (folder: string): boolean => {
    const modules = dirname(folder)
    if (basename(folder) !== '.bin' || basename(modules) !== 'node_modules')
      return false
    const owner = dirname(modules)
    const id = folderId(owner)
    if (id !== undefined && aboveIds.has(id))
      return true
    // The same goes for the packages of any other repository.
    return findProjects(owner, env).length > 0
  }
  const isMachineFolder = (entry: string): boolean => {
    if (!isAbsolute(entry))
      return false
    const names = [resolve(entry), realPlace(entry)]
    if (names.some(isPackageFolder))
      return false
    const ids = folderIds(names.flatMap(withParents))
    return !(yarnId !== undefined && ids.has(yarnId)) && projectIds.every(id => !ids.has(id))
  }

  const entries = env.PATH.split(delimiter)
  const kept = entries.filter(isMachineFolder)
  const removed = entries.filter(entry => !kept.includes(entry)).map(entry => resolve(here ?? '/', entry))
  // An empty PATH means the current folder on most systems.
  if (removed.length > 0)
    env.PATH = kept.length > 0 ? kept.join(delimiter) : SYSTEM_PATH
  // Jobs put this folder first on their own PATH.
  if (env.PNPM_HOME && !isMachineFolder(env.PNPM_HOME))
    delete env.PNPM_HOME

  const isIn = (folders: readonly string[], program: string): boolean => folders.some(folder => existsSync(join(folder, program)))
  return NAMED_PROGRAMS.filter(program => isIn(removed, program) && !isIn(kept, program))
}

/** One sentence for a person whose program is only in the project. */
export function explainProjectPrograms(programs: readonly string[]): string {
  const names = programs.length < 2 ? programs.join('') : `${programs.slice(0, -1).join(', ')} and ${programs.at(-1)}`
  return `Pulldemon starts programs only from your machine's own folders, and it found ${names} only in this project. Install ${programs.length === 1 ? 'it' : 'them'} for your user account.`
}

/**
 * A notice for a person whose start could already use files of a branch that may not be theirs. The trust
 * gate makes the decisions. This only shows the way that needs no checkout. `program` is our own file.
 */
export async function explainOtherBranch(env: NodeJS.ProcessEnv, cwd: string | undefined, program: string): Promise<string | undefined> {
  if (cwd === undefined)
    return undefined
  const projectIds = folderIds(findRepositories(realPlace(cwd)))
  const isFromProject = [...folderIds(withParents(realPlace(program)))].some(id => projectIds.has(id))
  if (env.npm_command !== 'exec' && !isFromProject)
    return undefined
  const change = await readLocalChange(
    async (command, args) => promisify(execFile)(command, args, { cwd, env, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })
      .then(({ stdout }) => stdout.trim(), () => undefined),
    'HEAD',
  )
  // Without a commit, there is no branch to speak of.
  if (change._tag !== 'LocalChange' || !change.unknownCommit || change.unknownCommit.tip === 'HEAD')
    return undefined
  return [
    `Some commits on this branch may not be yours. ${isFromProject ? 'This copy of Pulldemon belongs to the project' : 'npx can use files of a branch before Pulldemon starts'}, and Pulldemon cannot stop or undo that.`,
    'To review someone else\'s change, stay on your own branch and run: npx pulldemon review --pr <number>',
    'To review a branch that you have checked out, run this once: npm install --global pulldemon. Then run: pulldemon review',
  ].join('\n')
}
