import type { OnboardExecFn } from '../onboard.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PullRequestFacts, PullRequestReport, ReportTrust, RepositoryReport, TextLink } from './report.ts'
import { isOwnCheck } from '../core/checks.ts'
import { githubObject } from '../github-auth.ts'
import { readOriginRepository } from '../local-review.ts'
import { plural } from '../review-format.ts'
import { err, ok } from '../types.ts'
import { buildReport, buildRepositoryReport, githubUrl } from './report.ts'

export interface ReportsBackend {
  readRepository: (options?: { fresh?: boolean }) => Promise<Result<RepositoryReport, TaskFailure>>
  readReport: (number: number) => Promise<Result<PullRequestReport & { checks: ReportChecks }, TaskFailure>>
}

export interface ReportChecks { text: string, failed: TextLink[] }

export interface ReportsBackendOptions {
  /** Runs `git` and `gh`. The person's own GitHub login does every read. */
  exec: OnboardExecFn
  cwd: string
  /** Without a name, the page uses the GitHub repository of the folder. */
  repository?: string
  botName?: string
  now?: () => number
}

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const FRESH_MS = 60_000
const PAGE_SIZE = 100
const MAX_PULL_PAGES = 10
const MAX_COMMENT_PAGES = 30
const PARALLEL_READS = 6
const MAX_OUTPUT_CHARS = 64 * 1024 * 1024
const UNREADABLE: TaskFailure = { _tag: 'Transient', message: 'GitHub sent an answer that Pulldemon cannot read. Try again.' }
const NAME_REPOSITORY = 'Go to a project from GitHub and run npx pulldemon ui there. Or name one: npx pulldemon ui --repo owner/name'

// GitHub sends about 20 KB for each pull request. `gh` keeps only the fields that we read.
const PULL_FIELDS = '{number, title, body, state, draft, merged_at, created_at, updated_at, merge_commit_sha, head: .head.sha, baseRef: .base.ref, baseSha: .base.sha, repository: .base.repo.full_name}'
const COMMENT_FIELDS = '{id, body, html_url, issue_url, author_association, updated_at, user: (.user | if . then {login, type} else null end), performed_via_github_app: (.performed_via_github_app | if . then {slug, owner: {login: .owner.login}} else null end)}'
const PULLS_FILTER = `{count: length, items: [.[] | ${PULL_FIELDS}]}`
const COMMENTS_FILTER = `{count: length, items: [.[] | select((.body // "") | contains("<!-- pulld:")) | ${COMMENT_FIELDS}]}`

function explainFailure(detail: string, what: string): TaskFailure {
  if (detail.includes('ENOENT'))
    return { _tag: 'Configuration', message: 'This page needs the GitHub CLI. Install it from https://cli.github.com, then run: gh auth login' }
  if (/gh auth login|HTTP 401/.test(detail))
    return { _tag: 'Authorization', message: 'The GitHub CLI is not signed in. Run: gh auth login' }
  if (/rate limit/i.test(detail))
    return { _tag: 'Capacity', message: 'GitHub asked for fewer requests. Try again in a few minutes.' }
  if (detail.includes('HTTP 404'))
    return { _tag: 'Permanent', message: `GitHub did not find ${what}. Check the name, and check that your GitHub login can open it.` }
  return { _tag: 'Transient', message: `GitHub did not answer. Try again. It said: ${detail.trim().split('\n')[0]!.slice(0, 200)}` }
}

interface Page { count: number, items: Record<string, unknown>[] }

function parsePage(value: unknown): Page | undefined {
  const page = githubObject(value)
  if (typeof page?.count !== 'number' || !Array.isArray(page.items))
    return
  return { count: page.count, items: page.items.map(githubObject).filter(item => item !== null) }
}

function readPull(raw: Record<string, unknown>): Omit<PullRequestFacts, 'comments'> | undefined {
  const { number, title, body, state, draft, merged_at: mergedAt, created_at: createdAt, updated_at: updatedAt, merge_commit_sha: merge, head } = raw
  if (typeof number !== 'number' || typeof title !== 'string' || typeof head !== 'string' || typeof createdAt !== 'string' || typeof updatedAt !== 'string')
    return
  return {
    number,
    title,
    body: typeof body === 'string' ? body : '',
    state: typeof mergedAt === 'string' ? 'merged' : state === 'open' ? 'open' : 'closed',
    draft: draft === true,
    headSha: head.toLowerCase(),
    ...(typeof raw.baseRef === 'string' && typeof raw.baseSha === 'string' ? { baseRef: raw.baseRef, baseSha: raw.baseSha } : {}),
    mergeCommitSha: typeof merge === 'string' ? merge.toLowerCase() : '',
    createdAt,
    updatedAt,
    ...(typeof mergedAt === 'string' ? { mergedAt } : {}),
  }
}

const OWN_CHECKS = /^(?:pulld|pulldemon)\b/i

function describeChecks(pages: readonly Result<Page, TaskFailure>[]): ReportChecks {
  const read = pages.flatMap(page => page._tag === 'Ok' ? [page.value] : [])
  // Our own check and job only repeat the answer.
  const checks = read.flatMap(({ items }) => items).filter(({ name }) => !OWN_CHECKS.test(String(name)) && !isOwnCheck(String(name)))
  const failed = checks.filter(({ result }) => !/^(?:success|neutral|skipped|pending|queued|in_progress|waiting|requested)$/.test(String(result)))
    .map(({ name, url }) => ({ text: String(name), ...(githubUrl(url) ? { url: githubUrl(url)! } : {}) }))
  const has = (...results: string[]) => checks.some(({ result }) => results.includes(String(result)))
  const text = failed.length > 0
    ? `${plural(failed.length, 'check')} failed.`
    : read.length < pages.length
      ? 'GitHub did not show the checks.'
      : read.some(({ count, items }) => count > items.length)
        ? 'GitHub has more checks than this page reads.'
        : has('pending', 'queued', 'in_progress', 'waiting', 'requested')
          ? 'The checks are still running.'
          : has('success') ? 'The checks passed.' : checks.length > 0 ? 'Every check was skipped.' : 'We found no checks on this commit.'
  return { text, failed }
}

/** Reads GitHub through the person's own `gh` login. It keeps nothing on disk, and it never writes. */
export function createReportsBackend({ exec, cwd, repository: named, botName, now = Date.now }: ReportsBackendOptions): ReportsBackend {
  const api = async (path: string, filter: string, what: string): Promise<Result<unknown, TaskFailure>> => {
    const run = await Promise.resolve().then(() => exec('gh', ['api', path, '--jq', filter], { cwd, maxOutputChars: MAX_OUTPUT_CHARS })).then(ok, (error: unknown) => err(explainFailure(error instanceof Error ? error.message : String(error), what)))
    if (run._tag === 'Err')
      return run
    if (run.value.exitCode !== 0)
      return err(explainFailure(run.value.stderr || run.value.stdout, what))
    try {
      return ok(JSON.parse(run.value.stdout))
    }
    catch {
      return err(UNREADABLE)
    }
  }
  const readPage = async (path: string, filter: string, what: string): Promise<Result<Page, TaskFailure>> => {
    const answer = await api(path, filter, what)
    if (answer._tag === 'Err')
      return answer
    const page = parsePage(answer.value)
    return page ? ok(page) : err(UNREADABLE)
  }
  /** `complete` is false when a full page was the last one that we may read. */
  const readPages = async (path: string, filter: string, what: string, maxPages: number, isEnough: (page: Page) => boolean = () => false): Promise<Result<{ items: Record<string, unknown>[], complete: boolean }, TaskFailure>> => {
    const items: Record<string, unknown>[] = []
    for (let number = 1; number <= maxPages; number++) {
      const page = await readPage(`${path}&per_page=${PAGE_SIZE}&page=${number}`, filter, what)
      if (page._tag === 'Err')
        return page
      items.push(...page.value.items)
      if (page.value.count < PAGE_SIZE || isEnough(page.value))
        return ok({ items, complete: true })
    }
    return ok({ items, complete: false })
  }
  const readComments = (repository: string, number: number) => readPages(`repos/${repository}/issues/${number}/comments?sort=created`, COMMENTS_FILTER, `pull request #${number}`, MAX_COMMENT_PAGES)

  const findRepository = async (): Promise<Result<string, TaskFailure>> => {
    if (named)
      return ok(named)
    const origin = await readOriginRepository(exec, cwd)
    if (origin && (!origin.hostname || origin.hostname === 'github.com'))
      return ok(origin.repository)
    return err({ _tag: 'Configuration', message: `${origin ? `This page reads only github.com. This project is on ${origin.hostname}.` : 'This folder has no GitHub repository.'} ${NAME_REPOSITORY}` })
  }
  const trustIn = (repository: string): ReportTrust => ({ repository, ...(botName ? { botName } : {}) })

  const readRepository = async (): Promise<Result<RepositoryReport, TaskFailure>> => {
    const found = await findRepository()
    if (found._tag === 'Err')
      return found
    const readAt = new Date(now()).toISOString()
    const since = new Date(now() - WINDOW_MS).toISOString()
    const [listed, recent] = await Promise.all([
      readPages(`repos/${found.value}/pulls?state=all&sort=updated&direction=desc`, PULLS_FILTER, found.value, MAX_PULL_PAGES, ({ items }) => String(items.at(-1)?.updated_at) < since),
      // The oldest first, so that a new comment never moves one to a page that we have read.
      readPages(`repos/${found.value}/issues/comments?sort=created&direction=asc&since=${encodeURIComponent(since)}`, COMMENTS_FILTER, found.value, MAX_COMMENT_PAGES),
    ])
    if (listed._tag === 'Err')
      return listed
    if (recent._tag === 'Err')
      return recent
    // GitHub follows an old name to the new one, and the owner decides which App we trust.
    const repository = typeof listed.value.items[0]?.repository === 'string' ? listed.value.items[0].repository : found.value
    const pulls = listed.value.items.flatMap(raw => readPull(raw) ?? []).filter(({ state, updatedAt }) => state !== 'closed' && updatedAt >= since)
    const comments = new Map<number, Record<string, unknown>[]>()
    for (const comment of recent.value.items) {
      const number = Number(/\/(\d+)$/.exec(String(comment.issue_url))?.[1])
      comments.set(number, [...comments.get(number) ?? [], comment])
    }
    let complete = listed.value.complete && recent.value.complete
    // An older pull request can have a comment that nobody changed since then.
    const older = pulls.filter(({ createdAt }) => createdAt < since)
    for (let index = 0; index < older.length; index += PARALLEL_READS) {
      const batch = older.slice(index, index + PARALLEL_READS)
      for (const [at, read] of (await Promise.all(batch.map(({ number }) => readComments(repository, number)))).entries()) {
        if (read._tag === 'Err')
          return read
        comments.set(batch[at]!.number, read.value.items)
        complete &&= read.value.complete
      }
    }
    return ok(buildRepositoryReport({ repository, complete, since, readAt, pulls: pulls.map(pull => ({ ...pull, comments: comments.get(pull.number) ?? [] })) }, trustIn(repository)))
  }

  let last: { at: number, report: ReturnType<typeof readRepository> } | undefined
  return {
    // The list, the stats and a reload share one read.
    readRepository: async ({ fresh = false } = {}) => {
      if (!last || fresh || now() - last.at > FRESH_MS)
        last = { at: now(), report: readRepository() }
      const current = last
      const report = await current.report
      if (report._tag === 'Err' && last === current)
        last = undefined
      return report
    },
    readReport: async (number) => {
      const found = await findRepository()
      if (found._tag === 'Err')
        return found
      const what = `pull request #${number} in ${found.value}`
      const [raw, comments] = await Promise.all([api(`repos/${found.value}/pulls/${number}`, PULL_FIELDS, what), readComments(found.value, number)])
      if (raw._tag === 'Err')
        return raw
      if (comments._tag === 'Err')
        return comments
      const answer = githubObject(raw.value)
      const pull = answer && readPull(answer)
      if (!pull)
        return err(UNREADABLE)
      const repository = typeof answer.repository === 'string' ? answer.repository : found.value
      const commit = `repos/${repository}/commits/${pull.headSha}`
      const checks = await Promise.all([
        readPage(`${commit}/check-runs?per_page=${PAGE_SIZE}`, '{count: .total_count, items: [.check_runs[] | {name, result: (.conclusion // .status), url: .html_url}]}', what),
        readPage(`${commit}/status?per_page=${PAGE_SIZE}`, '{count: .total_count, items: [.statuses[] | {name: .context, result: .state, url: .target_url}]}', what),
      ])
      const report = buildReport({ ...pull, comments: comments.value.items }, trustIn(repository))
      return ok({ ...report, gaps: [...report.gaps, ...(comments.value.complete ? [] : ['This pull request has more comments than this page reads. A newer review can be missing.'])], checks: describeChecks(checks) })
    },
  }
}
