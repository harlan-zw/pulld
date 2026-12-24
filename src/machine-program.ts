import type { Result } from './types.ts'
import { accessSync, constants, realpathSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { err } from './types.ts'

const SYSTEM_PATH = '/usr/bin:/bin'

function realPlace(path: string): string {
  try {
    return realpathSync.native(path)
  }
  catch {
    // A folder that does not exist yet has no other place.
    return resolve(path)
  }
}

function canRun(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

/**
 * Leaves out the folders that a program of the machine never comes from: a relative one, and one inside the project.
 * A link counts by both of its places, because each of them can change.
 */
export function machinePath(path: string, project?: string, systemPath = SYSTEM_PATH): string {
  const roots = project === undefined ? [] : [resolve(project), realPlace(project)]
  const isInProject = (folder: string) => [resolve(folder), realPlace(folder)].some(place => roots.some(root => place === root || place.startsWith(root.endsWith(sep) ? root : root + sep)))
  return path.split(delimiter).filter(folder => isAbsolute(folder) && !isInProject(folder)).join(delimiter) || systemPath
}

function findOnPath(name: string, path: string): string | undefined {
  return path.split(delimiter).filter(isAbsolute).map(folder => join(folder, name)).find(canRun)
}

/** Names a program of the machine for a start in the project. */
export function machineProgram(name: string, path: string | undefined, project?: string): string {
  if (path === undefined)
    return name
  const kept = machinePath(path, project)
  return kept === path ? name : findOnPath(name, kept) ?? `/usr/bin/${name}`
}

let pathOfWorkflow: string | undefined

/** The PATH that the person set. Only their own check command gets it, for example to find `.venv/bin`. */
export function checkCommandPath(): string | undefined {
  return pathOfWorkflow ?? process.env.PATH
}

/** Runs the Action with the programs of the machine. Everything that it starts reads this PATH. */
export async function withMachinePrograms<T>(project: string, run: () => Promise<Result<T>>, { systemPath = SYSTEM_PATH } = {}): Promise<Result<T>> {
  const before = process.env.PATH
  if (before === undefined || pathOfWorkflow !== undefined)
    return run()
  const kept = machinePath(before, project, systemPath)
  const missing = ['git', 'bwrap'].find(name => findOnPath(name, before.split(delimiter).map(folder => resolve(project, folder)).join(delimiter)) && !findOnPath(name, kept))
  if (missing)
    return err({ _tag: 'Configuration', message: `Pulldemon found ${missing} only inside the project, and it starts no program from there. Install ${missing} on the machine.` })
  pathOfWorkflow = before
  process.env.PATH = kept
  try {
    return await run()
  }
  finally {
    process.env.PATH = before
    pathOfWorkflow = undefined
  }
}

/** The environment for a program that we start in a project. */
export function machineEnv(env: NodeJS.ProcessEnv, project?: string): NodeJS.ProcessEnv {
  return env.PATH === undefined ? env : { ...env, PATH: machinePath(env.PATH, project) }
}
