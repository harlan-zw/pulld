import type { Dirent } from 'node:fs'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, readdir, readFile, rename, rm } from 'node:fs/promises'
import process from 'node:process'
import { comparableName } from './agent-files.ts'

/**
 * Git takes any folder with the right file names for a repository, and its settings can start a program.
 * With this setting, Git opens such a folder only when a caller names it.
 */
export function withExplicitGitFolders(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const next = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const count = Number.parseInt(next.GIT_CONFIG_COUNT ?? '', 10) || 0
  return {
    ...next,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'safe.bareRepository',
    [`GIT_CONFIG_VALUE_${count}`]: 'explicit',
  }
}

/**
 * True when Git would take a folder with these names for a repository.
 * `commondir` lets a folder borrow `objects` and `refs` from another one.
 */
export function isGitFolder(names: readonly string[]): boolean {
  const known = new Set(names.map(comparableName))
  return known.has('head') && ((known.has('objects') && known.has('refs')) || known.has('commondir'))
}

/** The one file that makes such a folder a repository. Without it, the other files are ordinary. */
export function isGitHeadFile(name: string): boolean {
  return comparableName(name) === 'head'
}

/** The `.git` folder or file of a repository inside a project. The id stays the same when it moves. */
export interface NestedRepository {
  path: string
  id: string
}

interface FoundRepository {
  // A name on disk is bytes, not always text.
  path: Buffer
  id: string
}

const inFolder = (folder: Buffer, name: Buffer) => Buffer.concat([folder, Buffer.from('/'), name])

function ignore(...codes: string[]) {
  return (error: NodeJS.ErrnoException) => {
    if (!codes.includes(error.code ?? ''))
      throw error
  }
}

/** Lists a folder, also one that we own and may not enter. A folder that is gone is empty. */
async function listFolder(folder: Buffer): Promise<Dirent<Buffer>[]> {
  const info = await lstat(folder).catch(ignore('ENOENT', 'EACCES'))
  // Another person owns the folder, or the one around it. Nothing from a job can be there.
  if (!info)
    return []
  if ((info.mode & 0o500) !== 0o500)
    await chmod(folder, 0o700).catch(ignore('ENOENT', 'EPERM'))
  const isOurs = info.uid === process.getuid?.()
  return await readdir(folder, { withFileTypes: true, encoding: 'buffer' }).catch(ignore('ENOENT', ...(isOurs ? [] : ['EACCES']))) ?? []
}

/** Git keeps a submodule in one small file, so its text is part of the id. */
async function identify(path: Buffer): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch(ignore('ENOENT', 'EACCES'))
  if (!info)
    return undefined
  const text = info.isFile() && info.size < 4096n ? await readFile(path, 'base64').catch(ignore('ENOENT', 'EACCES')) : undefined
  return `${info.dev}:${info.ino}${text === undefined ? '' : `:${text}`}`
}

interface Search {
  found: FoundRepository[]
  problem?: unknown
}

/** Leaves out the project itself, and never follows a link. Goes on after a folder that it cannot read. */
async function searchRepositories(project: string, start: readonly Buffer[] = [Buffer.from(project)]): Promise<Search> {
  const found: FoundRepository[] = []
  const root = Buffer.from(project)
  const folders: Buffer[] = [...start]
  let problem: unknown
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const entries = await listFolder(folder).catch((error: unknown) => {
      problem ??= error
      return []
    })
    for (const entry of entries) {
      const path = inFolder(folder, entry.name)
      if (comparableName(entry.name.toString()) !== '.git') {
        if (entry.isDirectory())
          folders.push(path)
      }
      else if (!folder.equals(root)) {
        const id = await identify(path)
        if (id)
          found.push({ path, id })
      }
    }
  }
  return { found, ...(problem === undefined ? {} : { problem }) }
}

/** Opens every folder first, because a removal stops at the first one without access. */
async function removeAll(path: Buffer): Promise<void> {
  const folders = (await lstat(path)).isDirectory() ? [path] : []
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    await chmod(folder, 0o700)
    for (const entry of await listFolder(folder)) {
      if (entry.isDirectory())
        folders.push(inFolder(folder, entry.name))
    }
  }
  await rm(path, { recursive: true, force: true })
}

async function removeFound({ found, problem: unread }: Search, known: ReadonlySet<string> = new Set()): Promise<void> {
  let problem = unread
  for (const { path, id } of found) {
    if (known.has(id))
      continue
    // With another name it is an ordinary folder at once, also when the removal stops halfway.
    const parent = path.subarray(0, path.lastIndexOf('/'))
    const removed = inFolder(parent, Buffer.from(`removed-${randomUUID()}`))
    const giveNewName = () => rename(path, removed)
    await giveNewName().catch(() => chmod(parent, 0o700).then(giveNewName)).then(() => removeAll(removed)).catch((error: unknown) => {
      problem ??= error
    })
  }
  if (problem !== undefined)
    throw problem
}

/** Turns every repository inside a project into an ordinary folder. */
export async function removeNestedRepositories(project: string): Promise<void> {
  await removeFound(await searchRepositories(project))
}

/** The clean-up after a command did not finish. */
export function isCleanupProblem(error: unknown): error is Error {
  return error instanceof Error && error.name === 'CleanupProblem'
}

/** Goes to a folder of the project step by step, and opens each step that we own. Behind a link there is no submodule, for Git too. */
async function openFolder(project: Buffer, path: Buffer): Promise<Buffer | undefined> {
  let folder = project
  for (const name of path.toString('latin1').split('/')) {
    folder = inFolder(folder, Buffer.from(name, 'latin1'))
    const info = await lstat(folder).catch(ignore('ENOENT', 'ENOTDIR', 'EACCES'))
    if (!info?.isDirectory())
      return undefined
    if ((info.mode & 0o700) !== 0o700)
      await chmod(folder, 0o700).catch(ignore('ENOENT', 'EPERM'))
  }
  return folder
}

/** Searches only in submodules. Everything else belongs to the person, for example the repositories that their tests make. */
async function searchSubmodules(project: string, submodules: readonly Buffer[]): Promise<Search> {
  const root = Buffer.from(project)
  const folders: Buffer[] = []
  for (const submodule of submodules) {
    const folder = await openFolder(root, submodule)
    if (folder)
      folders.push(folder)
  }
  const { found, ...rest } = await searchRepositories(project, folders)
  // One submodule can lie inside another one.
  return { found: [...new Map(found.map(repository => [repository.path.toString('hex'), repository])).values()], ...rest }
}

/** Runs a command in a project, and keeps its submodules as they were. */
export async function withSubmodules<T>(project: string, submodules: readonly Buffer[], run: (known: readonly NestedRepository[]) => Promise<T>): Promise<T> {
  const { found } = await searchSubmodules(project, submodules)
  // Only a path that is text can be an argument of a command.
  const known = found.filter(({ path }) => Buffer.from(path.toString()).equals(path)).map(({ path, id }) => ({ path: path.toString(), id }))
  try {
    return await run(known)
  }
  finally {
    await searchSubmodules(project, submodules).then(search => removeFound(search, new Set(found.map(({ id }) => id)))).catch((error: unknown) => {
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { name: 'CleanupProblem' })
    })
  }
}
