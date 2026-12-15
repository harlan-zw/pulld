import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { checkCommitRangeBinaryStatus } from './github.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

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
