import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { vi } from 'vitest'
import { findProgram } from '../../src/sandbox.ts'

export interface FakeComment {
  id: string
  url: string
  body: string
  /** GitHub's own answer to "did the signed-in account write this?" */
  viewerDidAuthor: boolean
  isMinimized: boolean
}

export interface FakeGitHubState {
  /** Replaces the REST answer for the pull request. GraphQL still tells the truth. */
  restPullRequest?: { json: unknown } | { error: string }
  comments: FakeComment[]
  /** Open pull requests of the signed-in account, newest first. Absent when GitHub CLI is not signed in. */
  mine?: { number: number, title: string, isCrossRepository: boolean }[]
  /** When set, GitHub refuses each comment write with this text. */
  refuseWrites?: string
  /** Every question about the pull request's comments fails with this message. */
  refuseReads?: string
  /** How long GitHub takes to answer a write. */
  writeDelayMs?: number
  /** How many writes to refuse. Absent means all of them. */
  refusals?: number
  /** When true, `gh` has no login for the server. */
  signedOut?: boolean
  /** Path to a JSONL file streamed by `gh event listen --follow` in tests. */
  eventStreamFile?: string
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
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const state = JSON.parse(readFileSync(join(__dirname, 'state.json'), 'utf8'))
appendFileSync(join(__dirname, 'calls.log'), args.join(' ') + '\\n')
appendFileSync(join(__dirname, 'tokens.log'), (process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN || 'none') + '\\n')
if (state.signedOut) {
  process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n')
  process.exit(4)
}
const pick = (object, names) => Object.fromEntries(names.map(name => [name, object[name]]))
function graphql({ query, variables }) {
  if (query.startsWith('mutation')) {
    if (state.writeDelayMs)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.writeDelayMs)
    if (state.refuseWrites && state.refusals !== 0) {
      state.refusals = state.refusals === undefined ? undefined : state.refusals - 1
      writeFileSync(join(__dirname, 'state.json'), JSON.stringify(state))
      process.stderr.write('gh: ' + state.refuseWrites + '\\n')
      process.exit(1)
    }
    let comment = state.comments.find(item => item.id === variables.id)
    if (query.includes('addComment')) {
      const id = 'IC_new' + state.comments.length
      comment = { id, url: 'https://github.com/acme/app/pull/7#issuecomment-' + id, viewerDidAuthor: true, isMinimized: false }
      state.comments.push(comment)
    }
    comment.body = variables.body
    writeFileSync(join(__dirname, 'state.json'), JSON.stringify(state))
    return query.includes('addComment')
      ? { addComment: { commentEdge: { node: pick(comment, ['url']) } } }
      : { updateIssueComment: { issueComment: pick(comment, ['url']) } }
  }
  if (query.includes('nodes(ids'))
    return { nodes: state.comments.filter(item => variables.ids.includes(item.id)).map(item => pick(item, ['id', 'body'])) }
  const end = variables.before ? Number(variables.before) : state.comments.length
  const start = Math.max(0, end - 100)
  const pull = state.api['repos/acme/app/pulls/7']
  return { repository: { pullRequest: {
    id: pull.node_id,
    state: pull.state.toUpperCase(),
    headRefOid: pull.head.sha,
    baseRefName: pull.base.ref,
    comments: {
      nodes: state.comments.slice(start, end).map(item => pick(item, ['id', 'viewerDidAuthor', 'isMinimized'])),
      pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
    },
  } } }
}
if (args[0] === 'pr' && args[1] === 'list' && args.includes('@me')) {
  if (!state.mine) {
    process.stderr.write('To get started with GitHub CLI, please run: gh auth login\\n')
    process.exit(4)
  }
  process.stdout.write(JSON.stringify(state.mine))
  process.exit(0)
}
if (args[1] === 'graphql' && state.refuseReads) {
  process.stderr.write('gh: ' + state.refuseReads + '\\n')
  process.exit(1)
}
if (args[1] === 'graphql') {
  process.stdout.write(JSON.stringify({ data: graphql(JSON.parse(readFileSync(0, 'utf8'))) }))
  process.exit(0)
}
if (args[0] === 'auth') {
  process.stdout.write(args[2] === 'get' ? state.credential : '')
  process.exit(0)
}
if (args[0] === 'event' && args[1] === 'listen') {
  if (!state.eventStreamFile) {
    process.stderr.write('unknown command "event" for "gh"\\n')
    process.exit(1)
  }
  const { existsSync } = require('node:fs')
  process.stderr.write('Listening for events.\\n')
  let offset = 0
  const flush = () => {
    if (!existsSync(state.eventStreamFile))
      return
    const text = readFileSync(state.eventStreamFile, 'utf8')
    if (text.length > offset) {
      process.stdout.write(text.slice(offset))
      offset = text.length
    }
  }
  flush()
  const timer = setInterval(flush, 25)
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0) })
  return
}
const isPullRequest = args.includes('repos/acme/app/pulls/7')
if (isPullRequest && state.restPullRequest) {
  if (state.restPullRequest.error) {
    process.stderr.write('gh: ' + state.restPullRequest.error + '\\n')
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(state.restPullRequest.json))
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
if (args.includes('--include'))
  process.stdout.write('HTTP/2.0 200 OK\\nDate: ' + new Date().toUTCString() + '\\r\\n\\r\\n')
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

  const state: FakeGitHubState = { api: { user: { id: 1 } }, diff: {}, credential: '', comments: [] }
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
    state.api['repos/acme/app/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1'] = [state.api['repos/acme/app/pulls/7']]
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
    /** The comments on the pull request, as GitHub holds them now. */
    comments: async () => (JSON.parse(await readFile(join(bin, 'state.json'), 'utf8')) as FakeGitHubState).comments,
    env: { HOME: root, XDG_CONFIG_HOME: root } satisfies NodeJS.ProcessEnv,
    /** The enterprise token that each `gh` call had, or `none`. */
    tokens: async () => (await readFile(join(bin, 'tokens.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    calls: async () => (await readFile(join(bin, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    remove: async () => {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    },
  }
}

export type FakeGitHub = Awaited<ReturnType<typeof fakeGitHub>>
