import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished } from 'vitest'

/** File name to content. `null` deletes the file. */
export type Changes = Record<string, string | null>
export type History = ReturnType<typeof createHistory>

const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A real repository, for a test about what a pull request changes. It starts on `main`. */
export function createHistory(files: Changes) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'pulld-history-'))
  onTestFinished(() => rmSync(workspaceDir, { recursive: true, force: true }))
  const git = (...args: string[]) => run(workspaceDir, ...args)
  const write = (changes: Changes) => {
    for (const [path, content] of Object.entries(changes)) {
      const file = join(workspaceDir, path)
      mkdirSync(dirname(file), { recursive: true })
      if (content === null)
        rmSync(file)
      else
        writeFileSync(file, content)
    }
    git('add', '-A')
  }
  /** Commits on the current branch and returns the commit. */
  const commit = (changes: Changes) => {
    write(changes)
    git('commit', '--quiet', '--allow-empty', '-m', 'change')
    return git('rev-parse', 'HEAD')
  }
  git('init', '--quiet', '-b', 'main')
  commit(files)
  return {
    workspaceDir,
    git,
    commit,
    /** Goes to a branch. A new one starts here. */
    on: (branch: string) => git('branch', '--list', branch) ? git('switch', '--quiet', branch) : git('switch', '--quiet', '-c', branch),
    /** Merges a branch. `by hand` holds files that the person changed in the merge itself. */
    merge: (branch: string, byHand: Changes = {}) => {
      git('merge', '--quiet', '--no-commit', '--no-ff', '-X', 'ours', branch)
      write(byHand)
      git('commit', '--quiet', '--allow-empty', '-m', `Merge ${branch}`)
      return git('rev-parse', 'HEAD')
    },
  }
}

/** What GitHub lists as the changed files of a pull request. */
export function changedFiles({ workspaceDir, baseSha, headSha }: { workspaceDir: string, baseSha: string, headSha: string }) {
  const range = `${baseSha}...${headSha}`
  return run(workspaceDir, 'diff', '--name-status', '--find-renames', range).split('\n').filter(Boolean).map((line) => {
    const [status = '', path = '', renamed] = line.split('\t')
    const patch = run(workspaceDir, 'diff', range, '--', path, ...(renamed ? [renamed] : [])).replace(/^[\s\S]*?(?=^@@ )/m, '')
    const count = (sign: string) => patch.split('\n').filter(row => row.startsWith(sign)).length
    return {
      filename: renamed ?? path,
      ...(renamed ? { previous_filename: path } : {}),
      status: { A: 'added', D: 'removed', M: 'modified' }[status[0]!] ?? 'renamed',
      additions: count('+'),
      deletions: count('-'),
      patch,
    }
  })
}
