import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { checkCommitRangeBinaryStatus } from './github.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

/**
 * The options of every diff that a review reads. Git settings on the machine, or a .gitmodules file,
 * must not change what the reviewer sees. Add a new option here, so that every route gets it.
 */
export const GIT_DIFF_NAMES = [
  '-c',
  'core.quotePath=true',
  '-c',
  'core.abbrev=auto',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'diff.suppressBlankEmpty=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--submodule=short',
  '--ignore-submodules=none',
  '--find-renames',
  '--diff-algorithm=default',
  '--indent-heuristic',
  '-O/dev/null',
] as const

/** Adds the lines around each change. `--unified` also makes Git print a patch, so a list of names must not use it. */
export const GIT_DIFF_PATCH = [...GIT_DIFF_NAMES, '--unified=3', '--inter-hunk-context=0'] as const

/** `GIT_DIFF_OPTS` wins over the options on the command line. */
export function gitDiffEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GIT_DIFF_OPTS: _options, GIT_EXTERNAL_DIFF: _program, ...rest } = env
  return rest
}

/** Reads `linguist-generated` marks at the base, because a pull request must not decide what its reviewer reads last. */
export async function readGeneratedMarks(workspaceDir: string, baseRef: string, paths: string[]): Promise<string[]> {
  const read = execFileAsync('git', ['check-attr', '--source', baseRef, '--stdin', '-z', 'linguist-generated'], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  read.child.stdin?.on('error', () => {
    // An older Git can exit before it reads the paths. The result below decides.
  })
  read.child.stdin?.end(paths.join('\0'))
  // The marks change only the order of files, so a failed read is safe.
  const fields = await read.then(result => result.stdout.split('\0'), () => [])
  const marked: string[] = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'set' || fields[i + 2] === 'true')
      marked.push(fields[i]!)
  }
  return marked
}

/** Reads what changed between two commits: for each file, its content before and after. */
export async function readChangedContent(workspaceDir: string, from: string, to: string): Promise<Map<string, string>> {
  const { stdout } = await execFileAsync('git', ['diff', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z', from, to], { cwd: workspaceDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const fields = stdout.split('\0')
  return new Map(fields.flatMap((field, i) => field.startsWith(':') && fields[i + 1] ? [[fields[i + 1]!, field] as const] : []))
}

/**
 * Names the files that a pull request changes only because it merged the default branch, which its base branch does not have yet.
 * The change must be the one that the default branch made: the same content before, and the same content after, and still the same
 * at the newest commit of the default branch. The same content alone proves nothing, because a backport has it too. Any doubt
 * returns no file, and then the review reads them all.
 */
export async function readMergedFiles(workspaceDir: string, { baseSha, headSha, defaultSha, includeSuperseded = false }: { baseSha: string, headSha: string, defaultSha: string, includeSuperseded?: boolean }): Promise<Set<string> | undefined> {
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: workspaceDir, encoding: 'utf8' }).then(({ stdout }) => stdout.trim())
  return (async () => {
    const start = await git('merge-base', baseSha, headSha)
    const [before, after] = await Promise.all([git('merge-base', start, defaultSha), git('merge-base', headSha, defaultSha)])
    // Without a merge there is nothing to find. Two histories that cross can also give an older commit as the end.
    if (before === after || await git('merge-base', before, after) !== before)
      return new Set<string>()
    const [here, there, later] = await Promise.all([
      readChangedContent(workspaceDir, start, headSha),
      readChangedContent(workspaceDir, before, after),
      includeSuperseded || after === defaultSha ? new Map<string, string>() : readChangedContent(workspaceDir, after, defaultSha),
    ])
    return new Set([...here].flatMap(([path, content]) => there.get(path) === content && !later.has(path) ? [path] : []))
  })().catch(() => undefined)
}

/** Keep subprocess execution outside the relay's review publisher. */
export const verifyGitCommitRangeBinaryStatus: typeof checkCommitRangeBinaryStatus = (workspaceDir, baseSha, headSha, runGit) =>
  checkCommitRangeBinaryStatus(workspaceDir, baseSha, headSha, runGit ?? (async (args, cwd) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })
      return ok(stdout)
    }
    catch {
      return err({ _tag: 'Transient', message: 'Git could not verify the reviewed commit range.' })
    }
  }))
