import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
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

/**
 * One id for what a pull request changes and the rules it is read against. A rebase that touches neither keeps the id.
 *
 * It compares every changed file as a whole, before and after. A patch without its line numbers would call the same
 * lines at another place the same change. No id means that the caller must review.
 */
export async function readChangeId(workspaceDir: string, options: {
  baseSha: string
  headSha: string
  /** File names that hold review rules or policy, in any folder. */
  ruleFiles: readonly string[]
}): Promise<string | undefined> {
  const { baseSha, headSha } = options
  if (!/^[a-f\d]{40}$/i.test(baseSha) || !/^[a-f\d]{40}$/i.test(headSha))
    return
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: workspaceDir, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    .then(result => result.stdout, () => undefined)
  // Repository settings can hide files from a diff. Turn each of those settings off.
  const files = await git('diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-relative', '--no-ext-diff', '--ignore-submodules=none', `${baseSha}...${headSha}`)
  const tree = await git('ls-tree', '-r', '-z', '--full-tree', baseSha)
  if (!files || tree === undefined)
    return

  const names = new Set(options.ruleFiles.map(name => name.toLowerCase()))
  const rules = tree.split('\0').flatMap((entry) => {
    const [meta, path] = entry.split('\t')
    if (!meta || !path || !names.has(posix.basename(path).toLowerCase()))
      return []
    const [mode, , blob] = meta.split(' ')
    return [{ mode, blob, path }]
  })
  const paths = new Set(rules.map(rule => rule.path))
  for (const rule of rules.filter(rule => rule.mode === '120000')) {
    // A link to another rule file is covered by that file. Any other target could change unseen.
    const target = await git('cat-file', 'blob', rule.blob!)
    if (target === undefined || !paths.has(posix.join(posix.dirname(rule.path), target)))
      return
  }
  return createHash('sha256').update(JSON.stringify([files, rules])).digest('hex')
}
