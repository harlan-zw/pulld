import type { Result, TaskFailure } from '../types.ts'
import { githubObject } from '../github-auth.ts'
import { err, ok } from '../types.ts'

/** Whose pull request it is. `src/trust.ts` decides. The watcher only follows the answer. */
export type Owner = { _tag: 'Yours' } | { _tag: 'Excluded', reason: string } | { _tag: 'SomeoneElse' } | { _tag: 'Unknown' }

export interface OpenPullRequest {
  number: number
  title: string
  url: string
  draft: boolean
  headSha: string
  baseRef: string
  /** Local time of the last push, or later. */
  pushedAt: number
  owner: Owner
}

export type PollSnapshot = { _tag: 'Unchanged' } | { _tag: 'Changed', pullRequests: OpenPullRequest[] }

/** Runs a program. It rejects when the program cannot start. */
export type WatchExec = (command: string, args: readonly string[]) => Promise<{ exitCode: number, stdout: string, stderr: string }>

const PAGE_SIZE = 100
const MAX_PAGES = 50
/** GitHub sends about 20 KB for each pull request. `gh` keeps only the fields that we read. */
const FIELDS = '[.[] | {number, title, html_url, draft, updated_at, user: (.user | if . then {id, login, type} else null end), base: {ref: .base.ref, repo: (.base.repo | {full_name, private})}, head: {sha: .head.sha, repo: (.head.repo | if . then {full_name} else null end)}}]'

interface Answer { status: number, headers: Map<string, string>, body: string }

/** Splits the output of `gh api --include`. The status line stays correct when `gh` exits with an error. */
function parseAnswer(stdout: string): Answer | undefined {
  const text = stdout.replaceAll('\r\n', '\n')
  const status = /^HTTP\/[\d.]+ (\d{3})\b/.exec(text)?.[1]
  if (!status)
    return undefined
  const end = text.indexOf('\n\n')
  const head = end === -1 ? text : text.slice(0, end)
  const headers = new Map(head.split('\n').slice(1).map((line) => {
    const colon = line.indexOf(':')
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()] as const
  }))
  return { status: Number(status), headers, body: end === -1 ? '' : text.slice(end + 2) }
}

function explainFailure(repository: string, answer: Answer | undefined, stderr: string, now: number): TaskFailure {
  const signIn = /https:\/\/github\.com\/\S*sso\S*/i.exec(stderr)?.[0]
  if (signIn)
    return { _tag: 'Authorization', message: `Your company needs a new sign-in for ${repository}. Open ${signIn}` }
  if (answer?.status === 401 || /gh auth login/.test(stderr))
    return { _tag: 'Authorization', message: 'GitHub does not accept your login. Run gh auth login.' }
  if (!answer || answer.status >= 500)
    return { _tag: 'Transient', message: 'GitHub did not answer.' }
  const { status, headers } = answer
  if (status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after') || /rate limit/i.test(stderr)))) {
    const seconds = Number(headers.get('retry-after'))
    // The reset time belongs to the hourly allowance. It says nothing while some of that is left.
    const reset = headers.get('x-ratelimit-remaining') === '0' ? Number(headers.get('x-ratelimit-reset')) * 1000 : 0
    const retryAt = seconds > 0 ? now + seconds * 1000 : reset
    return { _tag: 'Capacity', message: 'GitHub asked for fewer requests.', ...(retryAt > now ? { retryAt: new Date(retryAt).toISOString() } : {}) }
  }
  return status === 404 || status === 403
    ? { _tag: 'Configuration', message: `GitHub can't show ${repository} to you. Check the name, and check that your GitHub login can open it.` }
    : { _tag: 'Permanent', message: `GitHub answered ${repository} with HTTP ${status}.` }
}

/**
 * Lists the open pull requests of one repository through the person's own `gh` login.
 * It sends the last ETag, so an unchanged list costs nothing from their GitHub allowance.
 */
export function createPullRequestPoller({ exec, repository, readOwner }: {
  exec: WatchExec
  repository: string
  /** Decides whose pull request it is, from the raw GitHub answer. */
  readOwner: (pullRequest: Record<string, unknown>) => Promise<Result<Owner, TaskFailure>>
}): () => Promise<Result<PollSnapshot, TaskFailure>> {
  let etag: string | undefined

  const readPage = async (page: number, knownEtag?: string): Promise<Result<Answer, TaskFailure>> => {
    const path = `repos/${repository}/pulls?state=open&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`
    const args = ['api', '--include', '--jq', FIELDS, ...(knownEtag ? ['--header', `If-None-Match: ${knownEtag}`] : []), path]
    const run = await exec('gh', args).then(ok, (error: NodeJS.ErrnoException) => err<TaskFailure>(error.code === 'ENOENT'
      ? { _tag: 'Configuration', message: 'GitHub CLI is not installed. Get it from https://cli.github.com, then run gh auth login.' }
      : { _tag: 'Transient', message: 'GitHub did not answer.' }))
    if (run._tag === 'Err')
      return run
    const answer = parseAnswer(run.value.stdout)
    return answer && (answer.status === 200 || answer.status === 304)
      ? ok(answer)
      : err(explainFailure(repository, answer, run.value.stderr, Date.now()))
  }

  const parsePage = async ({ body, headers }: Answer): Promise<Result<OpenPullRequest[], TaskFailure>> => {
    const unreadable = err<TaskFailure>({ _tag: 'Transient', message: `GitHub sent an answer for ${repository} that Pulldemon can't read.` })
    let rows: unknown
    try {
      rows = JSON.parse(body)
    }
    catch {
      return unreadable
    }
    if (!Array.isArray(rows))
      return unreadable
    const found: OpenPullRequest[] = []
    const now = Date.now()
    const serverNow = Date.parse(headers.get('date') ?? '') || now
    for (const row of rows) {
      const raw = githubObject(row)
      const headSha = githubObject(raw?.head)?.sha
      const baseRef = githubObject(raw?.base)?.ref
      if (!raw || typeof raw.number !== 'number' || typeof headSha !== 'string' || typeof baseRef !== 'string')
        return unreadable
      const owner = await readOwner(raw)
      if (owner._tag === 'Err')
        return owner
      // A push always moves `updated_at`. GitHub's own clock measures the age, so a wrong local clock is harmless.
      const age = Math.max(0, serverNow - (Date.parse(String(raw.updated_at)) || serverNow))
      found.push({
        number: raw.number,
        title: String(raw.title ?? ''),
        url: String(raw.html_url ?? ''),
        draft: raw.draft === true,
        headSha,
        baseRef,
        pushedAt: now - age,
        owner: owner.value,
      })
    }
    return ok(found)
  }

  return async () => {
    const first = await readPage(1, etag)
    if (first._tag === 'Err')
      return first
    if (first.value.status === 304)
      return ok({ _tag: 'Unchanged' })
    const pullRequests: OpenPullRequest[] = []
    let answer = first.value
    for (let page = 1; ; page++) {
      const found = await parsePage(answer)
      if (found._tag === 'Err')
        return found
      pullRequests.push(...found.value)
      if (!answer.headers.get('link')?.includes('rel="next"'))
        break
      if (page === MAX_PAGES)
        return err({ _tag: 'Configuration', message: `${repository} has more than ${PAGE_SIZE * MAX_PAGES} open pull requests. Pulldemon can't watch it.` })
      const next = await readPage(page + 1)
      if (next._tag === 'Err')
        return next
      answer = next.value
    }
    // Keep the new ETag only now. After a half-read list or an unresolved owner, the next check must read it all again.
    etag = pullRequests.some(item => item.owner._tag === 'Unknown') ? undefined : first.value.headers.get('etag')
    return ok({ _tag: 'Changed', pullRequests })
  }
}
