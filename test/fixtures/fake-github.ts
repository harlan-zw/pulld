import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { vi } from 'vitest'
import { findProgram } from '../../src/sandbox.ts'

export interface FakeGitHubState {
  /** GitHub API path to JSON answer. */
  api: Record<string, unknown>
  /** GitHub API path to patch text. */
  diff: Record<string, string>
  /** What `gh auth git-credential get` prints. */
  credential: string
}

// Answers from state.json, like GitHub CLI does from the GitHub API.
const GIT_PROGRAM = findProgram('git', process.env.PATH) ?? 'git'
const GH_PROGRAM = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const state = JSON.parse(readFileSync(join(__dirname, 'state.json'), 'utf8'))
appendFileSync(join(__dirname, 'calls.log'), args.join(' ') + '\\n')
if (args[0] === 'auth') {
  process.stdout.write(args[2] === 'get' ? state.credential : '')
  process.exit(0)
}
const patch = args.includes('Accept: application/vnd.github.v3.diff')
const path = args[0] === 'api' ? args.slice(1).find(arg => arg.startsWith('repos/') || arg === 'user') : undefined
const answer = patch ? state.diff[path] : state.api[path]
if (answer === undefined) {
  process.stderr.write('gh: Not Found (HTTP 404)\\n')
  process.exit(1)
}
// GitHub CLI 2.107 refuses to print a terminal escape character. An older one does not know the option.
if (patch && answer.includes('\\u001B') && !args.includes('--allow-escape-sequences')) {
  process.stderr.write('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway\\n')
  process.exit(1)
}
if (args.includes('--allow-escape-sequences') && !(patch && answer.includes('\\u001B'))) {
  process.stderr.write('unknown flag: --allow-escape-sequences\\n')
  process.exit(1)
}
process.stdout.write(patch ? answer : JSON.stringify(answer))
`

export type Files = Record<string, string>

/**
 * A GitHub repository without GitHub. Git downloads from a real bare repository,
 * and a `gh` program on PATH answers API calls from a JSON file.
 */
export async function fakeGitHub(base: Files, change: Files) {
  const root = await mkdtemp(join(tmpdir(), 'pulld-fake-github-'))
  // Git applies `insteadOf` to the origin address too, so the folder has the name of the repository.
  const server = join(root, 'acme/app.git')
  const author = join(root, 'author')
  const checkout = join(root, 'checkout')
  const bin = join(root, 'bin')
  const git = (cwd: string, ...args: string[]) => execFileSync(GIT_PROGRAM, args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

  await mkdir(bin)
  await writeFile(join(root, 'gitconfig'), [
    '[user]\n\tname = Fixture\n\temail = fixture@example.org',
    '[init]\n\tdefaultBranch = main',
    `[url "${server}"]\n\tinsteadOf = https://github.com/acme/app.git`,
    '',
  ].join('\n'))
  await writeFile(join(bin, 'gh'), GH_PROGRAM)
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}')
  await chmod(join(bin, 'gh'), 0o755)
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'))
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)

  const commit = async (files: Files, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(author, path)), { recursive: true })
      await writeFile(join(author, path), content)
    }
    git(author, 'add', '-A')
    git(author, 'commit', '-qm', message)
    return git(author, 'rev-parse', 'HEAD')
  }

  git(root, 'init', '-q', '--bare', server)
  git(root, 'init', '-q', author)
  const firstBase = await commit(base, 'chore: start')
  git(author, 'push', '-q', server, 'main')
  git(root, 'clone', '-q', server, checkout)
  git(checkout, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git')

  git(author, 'switch', '-qc', 'feature')
  const headSha = await commit(change, 'feat: change')
  git(author, 'push', '-q', server, 'feature')

  const state: FakeGitHubState = { api: {}, diff: {}, credential: '' }
  const save = () => writeFile(join(bin, 'state.json'), JSON.stringify(state))
  /** Commits many paths that share one content. They go straight into the index, so no file is written. */
  const commitTree = async (content: string, paths: string[]) => {
    const blob = execFileSync(GIT_PROGRAM, ['hash-object', '-w', '--stdin'], { cwd: author, input: content, encoding: 'utf8' }).trim()
    execFileSync(GIT_PROGRAM, ['update-index', '--index-info'], { cwd: author, input: paths.map(path => `100644 ${blob}\t${path}\n`).join('') })
    git(author, 'commit', '-qm', 'chore: add many files')
    const sha = git(author, 'rev-parse', 'HEAD')
    git(author, 'push', '-qf', server, 'HEAD')
    return sha
  }
  /** Makes GitHub report `sha` as the newest commit of pull request 7. */
  const openPullRequest = async (sha: string, baseSha = firstBase) => {
    const compare = `repos/acme/app/compare/${baseSha}...${sha}`
    const names = git(author, 'diff', '--name-only', baseSha, sha).split('\n')
    state.api.user = { id: 1, login: 'octo' }
    state.api['repos/acme/app/pulls/7'] = {
      number: 7,
      node_id: 'PR_7',
      state: 'open',
      draft: false,
      merge_commit_sha: sha,
      title: 'feat: change',
      body: '',
      changed_files: names.length,
      user: { id: 1, login: 'octo', type: 'User' },
      base: { ref: 'main', sha: baseSha, repo: { full_name: 'acme/app', private: false } },
      head: { ref: 'feature', sha, repo: { full_name: 'acme/app' } },
    }
    state.api[compare] = { files: names.map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1, patch: '@@' })) }
    state.diff[compare] = `${git(author, 'diff', baseSha, sha)}\n`
    state.api['repos/acme/app/rules/branches/main?per_page=100'] = [{
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'CI / test' }] },
    }]
    state.api['repos/acme/app/branches/main'] = { protection: { enabled: false } }
    state.api[`repos/acme/app/commits/${sha}/check-runs?per_page=100`] = {
      total_count: 1,
      check_runs: [{ name: 'CI / test', status: 'completed', conclusion: 'success' }],
    }
    state.api[`repos/acme/app/commits/${sha}/status?per_page=100`] = { statuses: [] }
    for (const path of ['.pulld.yaml', 'REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md']) {
      const content = base[path]
      if (content !== undefined) {
        state.api[`repos/acme/app/contents/${path}?ref=${baseSha}`] = {
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(content).toString('base64'),
        }
      }
    }
    await save()
  }
  await openPullRequest(headSha)

  return {
    root,
    server,
    author,
    checkout,
    baseSha: firstBase,
    headSha,
    state,
    save,
    commit,
    commitTree,
    openPullRequest,
    git,
    env: { HOME: root, XDG_CONFIG_HOME: root } satisfies NodeJS.ProcessEnv,
    calls: async () => (await readFile(join(bin, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    remove: async () => {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    },
  }
}

export type FakeGitHub = Awaited<ReturnType<typeof fakeGitHub>>
