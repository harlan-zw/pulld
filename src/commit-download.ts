import type { Result, TaskFailure } from './types.ts'
import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { withExplicitGitFolders } from './git-folders.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60_000
const SIZE_CHECK_MS = 250

/** A Git repository to read from. `env` goes to every Git command that reads it. */
export interface CommitSource {
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface CommitDownload {
  url: string
  sha: string
  /** A folder that does not exist yet. The caller deletes it. */
  gitDir: string
  /** The environment of Git and of GitHub CLI, which gives Git the login. */
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  maxBytes?: number
  timeoutMs?: number
}

/** Points Git at one repository. A Git hook sets variables such as GIT_DIR, and they would win over the folder. */
function gitEnv(gitDir: string, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SHALLOW_FILE|GRAFT_FILE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT)$/.test(name)))
  return { ...env, GIT_DIR: gitDir, GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' }
}

async function downloadedBytes(gitDir: string): Promise<number> {
  const folder = join(gitDir, 'objects', 'pack')
  const names = await readdir(folder).catch(() => [])
  const sizes = await Promise.all(names.map(name => stat(join(folder, name)).then(file => file.size, () => 0)))
  return sizes.reduce((total, size) => total + size, 0)
}

/** Reads a commit from the person's own checkout, when it is there in full. Git only reads. */
export async function findCommitInCheckout(cwd: string, sha: string): Promise<CommitSource | undefined> {
  const env = { ...withExplicitGitFolders(process.env), GIT_NO_REPLACE_OBJECTS: '1' }
  const git = (...args: string[]) => execFileAsync('git', args, { cwd, env }).then(() => true, () => false)
  // A partial clone would download the missing files into the checkout.
  if (await git('config', '--get-regexp', String.raw`^(extensions\.partialclone|remote\..*\.promisor)$`))
    return undefined
  return await git('cat-file', '-e', `${sha}^{tree}`) ? { cwd, env } : undefined
}

/** Downloads the files of one commit into a new bare repository. Uses the login of GitHub CLI. */
export async function downloadCommit(options: CommitDownload): Promise<Result<CommitSource, TaskFailure>> {
  const { url, sha, gitDir, maxBytes = MAX_DOWNLOAD_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = options
  const env = gitEnv(gitDir, options.env ?? process.env)
  const tooLarge = new AbortController()
  const tooSlow = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([tooLarge.signal, tooSlow, ...(options.signal ? [options.signal] : [])])
  const failed = (message: string) => err<TaskFailure>({ _tag: 'Transient', message })

  const checkSize = async () => {
    if (await downloadedBytes(gitDir) > maxBytes)
      tooLarge.abort()
  }
  const watch = setInterval(() => void checkSize(), SIZE_CHECK_MS)
  try {
    await execFileAsync('git', ['init', '--quiet', '--bare', '--template=', gitDir], { env, signal })
    await execFileAsync('git', [
      ...['core.hooksPath=/dev/null', 'gc.auto=0', 'maintenance.auto=false', 'fetch.unpackLimit=1'].flatMap(setting => ['-c', setting]),
      ...['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'],
      ...['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', url, sha],
    ], { cwd: gitDir, env, signal })
    await checkSize()
  }
  catch (error) {
    if (!signal.aborted) {
      const detail = String((error as { stderr?: unknown }).stderr ?? '').trim().split('\n').at(-1)
      return failed(detail ? `Git could not download the commit: ${detail}` : 'Git could not download the commit.')
    }
  }
  finally {
    clearInterval(watch)
  }
  if (tooLarge.signal.aborted)
    return failed(`The repository is over ${Math.round(maxBytes / 1024 / 1024)} MB.`)
  if (tooSlow.aborted)
    return failed(`The download took over ${Math.round(timeoutMs / 1000)} seconds.`)
  if (options.signal?.aborted)
    return failed('The review was stopped.')
  return ok({ cwd: gitDir, env })
}
