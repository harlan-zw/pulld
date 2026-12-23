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
