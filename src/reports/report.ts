import type { ReviewResult, ReviewResultName, StoredProblem } from '../core/result.ts'
import { checksHeadline, MAX_IN_SIGHT, notReviewedHeadline } from '../core/render.ts'
import { blocksMerge, isFinished, MAX_MARKER_CHARS, readResultMarker } from '../core/result.ts'
import { githubObject } from '../github-auth.ts'
import { linkMergedChanges } from '../outcomes.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { isTrustedStateAuthor } from '../publisher/types.ts'
import { formatCliReviewMarker } from '../pull-request-comment.ts'
import { revisionVerdict, selectOverview } from '../review-decision.ts'
import { describeLostBlockers, extractReviewedSha, findingLocation, formatOverviewMarker, plural, readDismissedMarker, readFinishedReview, readReviewResult, sanitizeHttpsUrl } from '../review-format.ts'

/** One pull request, as GitHub describes it. */
export interface PullRequestFacts {
  number: number
  title: string
  body: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  headSha: string
  baseRef?: string
  baseSha?: string
  mergeCommitSha: string
  createdAt: string
  updatedAt: string
  mergedAt?: string
  /** As GitHub sent them. Anybody can write one, so nothing in them counts before `isOurComment`. */
  comments: readonly Record<string, unknown>[]
}

export interface RepositoryFacts {
  repository: string
  pulls: readonly PullRequestFacts[]
  /** False when GitHub had more than we read. Then no count is true. */
  complete: boolean
  since: string
  readAt: string
}

export interface ReportTrust {
  repository: string
  /** The login of an App that the person named. */
  botName?: string
}

/** Text with a link. Without a safe link there is only the text. */
export interface TextLink { text: string, url?: string }

type ProblemGroup = 'open' | 'not checked' | 'fixed' | 'rejected'

export interface ReportProblem {
  group: ProblemGroup
  title: string
  /** What it means for the merge. Never a score. */
  kind?: 'Fix before you merge' | 'Not confirmed' | 'Smaller problem'
  place?: TextLink
  why?: string
  fix?: string
  /** The commit on which a check found that it was gone. */
  commit?: TextLink
  note?: string
}

/** Which commit the last finished review read. */
type Covers = 'newest' | 'older' | 'part' | 'unnamed' | 'none'
/** The color of the answer. The words always say the same. */
type Tone = 'clear' | 'look' | 'problems' | 'none'

interface PullLine {
  number: number
  title: string
  url: string
  state: PullRequestFacts['state']
  draft: boolean
  updatedAt: string
  mergedAt?: string
  answer: string
  tone: Tone
  covers: Covers
}

/** The open problems, by what a person must do. */
export interface ListedPull extends PullLine {
  toFix: number
  /** Serious, and nobody could confirm it or look again. */
  toCheck: number
  optional: number
}

export interface PullRequestReport extends PullLine {
  repository: string
  newest: TextLink
  reviewed?: TextLink
  about?: string
  problems: ReportProblem[]
  others: { title: string, author: string, url?: string, commit?: TextLink }[]
  /** What the comment cannot give, in whole sentences. */
  gaps: string[]
  /** What the reviewer read, in the words of the comment. */
  read: string[]
  runUrl?: string
  commentUrl?: string
}

export interface StatPull { number: number, title: string, url: string, note?: string }
export interface StatPart { label: string, count: number, pulls: StatPull[] }
export interface Stat {
  count?: number
  of?: number
  /** We cannot find all of them, so the page never says that this is the whole number. */
  atLeast?: true
  /** Why there is no number. */
  missing?: string
  parts: StatPart[]
  notes: string[]
}

export interface RepositoryReport {
  repository: string
  complete: boolean
  since: string
  readAt: string
  pulls: ListedPull[]
  /** Open and merged pull requests without any review comment. */
  withoutReview: number
  /** Apps that write the same kind of comment, and that nobody told us to trust. */
  otherApps: { login: string, pulls: number }[]
  stats: { merged?: number, reviewed: Stat, problems: Stat, openAtMerge: Stat, laterFix: Stat }
}

/** One pull request can decide a share of a smaller sample. */
const MIN_SAMPLE = 5
/** `cleanLine` cuts a stored reason at 240 characters. */
const CUT_REASON_CHARS = 235

const TONES: Record<string, Tone> = { '🟢': 'clear', '🟡': 'look', '🔴': 'problems' }

/** What needs a person comes first. */
const TONE_ORDER: readonly Tone[] = ['problems', 'look', 'clear', 'none']

/** GitHub names the App that wrote a comment, and who owns it. Nobody else can write as that App. */
function isAppOfOwner(comment: Record<string, unknown>, repository: string): boolean {
  const user = githubObject(comment.user)
  const app = githubObject(comment.performed_via_github_app)
  const owner = githubObject(app?.owner)?.login
  return user?.type === 'Bot' && typeof app?.slug === 'string' && user.login === `${app.slug}[bot]`
    && typeof owner === 'string' && owner.toLowerCase() === repository.split('/')[0]!.toLowerCase()
}

/** A stranger can paste our hidden lines into a comment. Only GitHub's own facts about the author count. */
function isOurComment(comment: Record<string, unknown>, { repository, botName }: ReportTrust): boolean {
  return isTrustedStateAuthor(comment, botName ? { actorLogin: botName } : {}) || isAppOfOwner(comment, repository)
}

function hiddenLines(body: string): string[] {
  const lines = body.trimStart().split(/\r?\n/)
  const end = lines.findIndex(line => !/^<!-- pulld:[^>]+ -->$/.test(line.trim()))
  return end < 0 ? lines : lines.slice(0, end)
}

function isReviewOf(body: unknown, number: number): body is string {
  const first = typeof body === 'string' ? hiddenLines(body)[0] : undefined
  return first === formatOverviewMarker(number) || first === formatCliReviewMarker(number)
}

interface FoundReview {
  conflict: boolean
  unverifiedBase: boolean
  body: string
  /** What the comment says now. */
  now: ReviewResult | undefined
  /** The last review that reached a result. */
  finished: ReviewResult | undefined
  reviewedSha: string | undefined
  covers: Covers
  /** The comment holds every problem, with its state. An older release stored none. */
  isWhole: boolean
  isStored: boolean
  dismissed: ReadonlySet<string>
  url: string | undefined
}

function findReview(pull: PullRequestFacts, trust: ReportTrust): FoundReview | undefined {
  const ours = pull.comments.filter(comment => isOurComment(comment, trust))
  const dismissed = new Set(ours.flatMap(({ body }) => (typeof body === 'string' && readDismissedMarker(body)) || []))
  const reviews = ours.flatMap((comment) => {
    const { body } = comment
    if (!isReviewOf(body, pull.number))
      return []
    const hidden = hiddenLines(body)
    const reviewedSha = extractReviewedSha(hidden.join('\n'))
    const finished = readFinishedReview(body)
    const now = readReviewResult(body)
    const unverifiedBase = pull.state === 'open' && reviewedSha === pull.headSha && !!pull.baseSha && !!pull.baseRef
      && now !== undefined && isFinished(now) && !now.partial
      && typeof revisionVerdict(body, { headSha: pull.headSha, baseSha: pull.baseSha, baseRef: pull.baseRef }) === 'string'
    const covers: Covers = !finished || unverifiedBase ? 'none' : reviewedSha === pull.headSha ? 'newest' : reviewedSha ? 'older' : finished.partial ? 'part' : 'unnamed'
    const isStored = readResultMarker(body) !== undefined
    // Nobody counts the fixed problems that leave a full marker first.
    const isFull = hidden.some(line => line.length > MAX_MARKER_CHARS * 0.9)
    const isWhole = isStored && finished !== undefined && !finished.omitted && !finished.lostBlockers && !isFull
    return [{ body, unverifiedBase, now, finished, reviewedSha, covers, isStored, isWhole, dismissed, url: githubUrl(comment.html_url), id: comment.id, updated_at: comment.updated_at }]
  })
  const { selected, conflict, previous } = selectOverview(reviews, pull)
  if (selected)
    return { ...selected, conflict, finished: previous }
}

/** The page opens no other site. */
export function githubUrl(value: unknown): string | undefined {
  const url = sanitizeHttpsUrl(typeof value === 'string' ? value : undefined)
  return url?.startsWith('https://github.com/') ? url : undefined
}

const pullUrl = (repository: string, number: number): string => `https://github.com/${repository}/pull/${number}`

function commitLink(repository: string, sha: string): TextLink {
  return { text: sha.slice(0, 7), ...(/^[a-f\d]{7,40}$/i.test(sha) ? { url: `https://github.com/${repository}/commit/${sha}` } : {}) }
}

/** Our own Markdown, as plain text. */
function plain(markdown: string): string {
  return markdown
    .replaceAll(/<!--.*?-->/g, '')
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replaceAll(/\*\*|~~|`/g, '')
    .replaceAll('&lt;', '<')
    .trim()
}

/** What an older release meant. Its first line has scores and inside words. */
function describeOlderResult({ result, problems, lostBlockers = 0 }: ReviewResult): string {
  const toFix = problems.filter(isBlockingFinding).length + lostBlockers
  const notes = problems.filter(problem => !isBlockingFinding(problem)).length
  if (result === 'blocked' || (result === 'dismiss' && toFix > 0))
    return toFix > 0 ? `Fix ${plural(toFix, 'problem')} before you merge.` : 'Fix the problems before you merge.'
  if (result === 'dismiss')
    return 'Please check that you want this change.'
  if (result === 'ready')
    return checksHeadline({ kind: 'found', notes, smaller: notes > 0 }, undefined)
  if (result === 'review' || result === 'delicate')
    return `Please read this change yourself. ${checksHeadline({ kind: 'found', notes, smaller: notes > 0 }, undefined)}`
  if (result === 'waiting' || result === 'deferred')
    return 'Not reviewed.'
  return notReviewedHeadline({ state: result === 'reviewing' ? 'reviewing' : result === 'skipped' ? 'skipped' : 'failed' })
}

const OLDER_TONES: Partial<Record<ReviewResultName, Tone>> = { ready: 'clear', review: 'look', delicate: 'look', blocked: 'problems', dismiss: 'problems' }

function readAnswer({ body, now, isStored, conflict, unverifiedBase }: FoundReview): { answer: string, tone: Tone } {
  if (conflict)
    return { answer: 'Reviews disagree about this revision. Check the findings.', tone: 'problems' }
  if (unverifiedBase && !blocksMerge(now))
    return { answer: 'This review does not confirm the change against the current base.', tone: 'look' }
  const first = body.trimStart().split(/\r?\n/).find(line => !/^<!-- pulld:[^>]+ -->$/.test(line.trim())) ?? ''
  const [, dot = '', words = ''] = /^(\S+) \*\*(.+?)\*\*/.exec(first) ?? []
  if (isStored && words)
    return { answer: plain(words), tone: TONES[dot] ?? 'none' }
  return now ? { answer: describeOlderResult(now), tone: OLDER_TONES[now.result] ?? 'none' } : { answer: 'We cannot read the result in this comment.', tone: 'none' }
}

function groupOf(problem: StoredProblem, dismissed: ReadonlySet<string>): ProblemGroup {
  return dismissed.has(problem.id) ? 'rejected' : problem.state === 'fixed' ? 'fixed' : problem.state === 'open' ? 'open' : 'not checked'
}

function kindOf(problem: StoredProblem): NonNullable<ReportProblem['kind']> {
  return isBlockingFinding(problem) ? 'Fix before you merge' : problem.severity === 'critical' || problem.severity === 'high' ? 'Not confirmed' : 'Smaller problem'
}

function pullLine(pull: PullRequestFacts, review: FoundReview | undefined, repository: string): PullLine {
  const { number, title, state, draft, updatedAt, mergedAt } = pull
  return {
    number,
    title,
    url: pullUrl(repository, number),
    state,
    draft,
    updatedAt,
    ...(mergedAt ? { mergedAt } : {}),
    ...(review ? { ...readAnswer(review), covers: review.covers } : { answer: 'There is no review of this pull request.', tone: 'none' as const, covers: 'none' as const }),
  }
}

function wholeSentences(text: string): string {
  if (text.length < CUT_REASON_CHARS || /[.!?)"'`]$/.test(text))
    return text
  return /^.*[.!?](?=\s)/.exec(text)?.[0] ?? `${text}…`
}

function describeProblem(problem: StoredProblem, group: ProblemGroup, { repository, sha }: { repository: string, sha: string | undefined }): ReportProblem {
  // After an edit, the old line number can be another line. Only a check on this commit names a line that is right.
  const line = group === 'open' ? problem.line : group === 'fixed' ? problem.proofLine : undefined
  const at = group === 'fixed' ? problem.commit ?? sha : sha
  const url = /\]\((\S+)\)$/.exec(findingLocation(repository, at, problem.path, line))?.[1]
  return {
    group,
    title: problem.summary,
    kind: kindOf(problem),
    ...(problem.path ? { place: { text: line ? `${problem.path}:${line}` : problem.path, ...(url ? { url } : {}) } } : {}),
    ...(problem.why ? { why: wholeSentences(problem.why) } : {}),
    ...(problem.fix ? { fix: problem.fix } : {}),
    ...(group === 'fixed' && problem.commit ? { commit: commitLink(repository, problem.commit) } : {}),
    ...(problem.state === 'not raised' && group === 'not checked' ? { note: 'The reviewer could not tell if this is fixed.' } : {}),
  }
}

const GROUPS: readonly ProblemGroup[] = ['open', 'not checked', 'fixed', 'rejected']

/** The paragraph that says what was read. The checks have their own place on the page. */
function describeRead(body: string): string[] {
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex(line => /^Reviewed (?:\[`|the new lines from |this change\b)/.test(line))
  if (start < 0)
    return []
  const end = lines.findIndex((line, index) => index > start && line.trim() === '')
  return lines.slice(start, end < 0 ? undefined : end)
    .map(line => plain(line.split('<!-- pulld:checks:coverage -->')[0]!).replace(/ (?:Checks passed|Tests not run|Checks are still running|We could not read your checks)\.$/, ''))
    .filter(Boolean)
}

function describeGaps({ body, finished, isStored }: FoundReview, problems: readonly ReportProblem[]): string[] {
  if (!isStored)
    return ['An older release wrote this comment. It does not say which problems were fixed.']
  const stored = problems.filter(({ group, kind }) => group === 'open' && kind !== 'Fix before you merge').length
  // The green first line counts all of them. A list with "more" leaves out the ones that stand above it.
  const [, all] = /(\d+) (?:smaller problems?\.\*\*|(?:optional notes?|smaller problems?)<\/summary>)/.exec(body) ?? []
  const [, more] = /<summary>(\d+) more<\/summary>/.exec(body) ?? []
  const smallNotes = Number(all ?? (more ? Number(more) + Math.min(MAX_IN_SIGHT, stored) : 0)) - stored
  return [
    ...(finished?.omitted ? [`${plural(finished.omitted, 'more problem')} did not fit in the comment.`] : []),
    ...(finished?.lostBlockers ? [describeLostBlockers(finished.lostBlockers)] : []),
    ...(smallNotes > 0 ? [`The comment on GitHub has ${plural(smallNotes, 'small note')} that it does not store. You can read ${smallNotes === 1 ? 'it' : 'them'} there.`] : []),
  ]
}

/** Everything that our comment knows about one pull request. It leaves out what the comment does not hold. */
export function buildReport(pull: PullRequestFacts, trust: ReportTrust): PullRequestReport {
  const { repository } = trust
  const review = findReview(pull, trust)
  const line = { ...pullLine(pull, review, repository), repository, newest: commitLink(repository, pull.headSha) }
  if (!review)
    return { ...line, problems: [], others: [], gaps: [], read: [] }
  const { body, finished, reviewedSha, dismissed, url } = review
  const stored = finished?.problems ?? []
  const known = new Set(stored.map(problem => problem.id))
  const problems = [
    ...stored.map(problem => describeProblem(problem, groupOf(problem, dismissed), { repository, sha: reviewedSha })),
    ...[...dismissed].filter(id => !known.has(id)).map((): ReportProblem => ({ group: 'rejected', title: 'A problem that the comment no longer describes' })),
  ].toSorted((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || Number(b.kind === 'Fix before you merge') - Number(a.kind === 'Fix before you merge'))
  const run = new RegExp(`\\[(?:run )?logs\\]\\((https://github\\.com/${repository.replaceAll('.', '\\.')}/actions/runs/\\d+)\\)`, 'gi')
  const runUrl = [...body.matchAll(run)].at(-1)?.[1]
  return {
    ...line,
    ...(reviewedSha ? { reviewed: commitLink(repository, reviewedSha) } : {}),
    ...(finished?.about ? { about: finished.about } : {}),
    problems,
    others: (finished?.followed ?? []).map(({ problem, author, url: thread, commit }) => ({
      title: problem,
      author,
      ...(githubUrl(thread) ? { url: thread } : {}),
      ...(commit ? { commit: commitLink(repository, commit) } : {}),
    })),
    gaps: describeGaps(review, problems),
    read: describeRead(body),
    ...(runUrl ? { runUrl } : {}),
    ...(url ? { commentUrl: url } : {}),
  }
}

const COVERS_NOTE: Record<Covers, string> = {
  newest: '',
  older: 'The review read an older commit.',
  part: 'The review read only a part of the change.',
  unnamed: 'The comment does not name the commit.',
  none: 'No review finished.',
}

/** Apps that wrote a review here and that do not count. A person can then choose one by name. */
function otherAppsOf(pull: PullRequestFacts, trust: ReportTrust): string[] {
  return [...new Set(pull.comments.filter(comment => isReviewOf(comment.body, pull.number) && !isOurComment(comment, trust)).map(comment => githubObject(comment.user)).flatMap(user => user?.type === 'Bot' && typeof user.login === 'string' ? [user.login] : []))]
}

interface Reviewed { pull: PullRequestFacts, review: FoundReview | undefined, otherApps: string[] }

function buildStats({ repository, complete, since }: RepositoryFacts, all: readonly Reviewed[]): RepositoryReport['stats'] {
  const empty = (missing: string): Stat => ({ missing, parts: [], notes: [] })
  if (!complete) {
    const cut = empty('This repository has more pull requests or comments than this page reads. A number would be too low.')
    return { reviewed: cut, problems: cut, openAtMerge: cut, laterFix: cut }
  }
  const merged = all.filter(({ pull }) => pull.mergedAt !== undefined && pull.mergedAt >= since)
  const row = ({ pull }: Reviewed, note?: string): StatPull => ({ number: pull.number, title: pull.title, url: pullUrl(repository, pull.number), ...(note ? { note } : {}) })
  const part = (label: string, pulls: StatPull[], count = pulls.length): StatPart => ({ label, count, pulls })
  /** A small sample still shows its pull requests, because those are facts. */
  const share = (of: number, count: number, what: string, parts: StatPart[], notes: string[] = []): Stat => ({
    ...(of >= MIN_SAMPLE ? { count, of } : { missing: `Only ${plural(of, 'pull request')} ${what}. We show a number from ${MIN_SAMPLE}.` }),
    parts,
    notes,
  })

  const isCurrent = ({ review }: Reviewed) => review?.covers === 'newest'
  const current = merged.filter(isCurrent)
  const reviewed = share(merged.length, current.length, 'merged', [
    part('Reviewed', current.map(item => row(item))),
    part('Not reviewed', merged.filter(item => !isCurrent(item)).map(item => row(item, item.review ? COVERS_NOTE[item.review.covers] : item.otherApps.length > 0 ? `Only a review by ${item.otherApps.join(' and ')}. It does not count here.` : 'No review comment.'))),
  ])

  const withResult = merged.filter(({ review }) => review?.finished)
  const whole = withResult.filter(({ review }) => review!.isWhole)
  const groups = ([['Fixed', 'fixed'], ['Rejected', 'rejected'], ['Open at the last review', 'open'], ['Not checked', 'not checked']] as const).map(([label, group]) => {
    const found = whole.flatMap((item) => {
      const { finished, dismissed } = item.review!
      const known = new Set(finished!.problems.map(problem => problem.id))
      const count = finished!.problems.filter(problem => groupOf(problem, dismissed) === group).length + (group === 'rejected' ? [...dismissed].filter(id => !known.has(id)).length : 0)
      return count > 0 ? [{ count, pull: row(item, plural(count, 'problem')) }] : []
    })
    return part(label, found.map(({ pull }) => pull), found.reduce((sum, { count }) => sum + count, 0))
  })
  const left = withResult.length - whole.length
  const problems: Stat = whole.length >= MIN_SAMPLE
    ? {
        count: groups.reduce((sum, { count }) => sum + count, 0),
        of: whole.length,
        parts: groups,
        notes: left > 0 ? [`${plural(left, 'other review')} ${left === 1 ? 'is' : 'are'} not in this number. Their comments do not hold every problem.`] : [],
      }
    : {
        missing: left > 0
          ? `Only ${whole.length} of ${plural(withResult.length, 'review')} stored every problem. The comments of an older release do not.`
          : `Only ${plural(whole.length, 'merged pull request')} had a finished review. We show a number from ${MIN_SAMPLE}.`,
        parts: groups.filter(({ count }) => count > 0),
        notes: [],
      }

  const serious = ({ review }: Reviewed, group: ProblemGroup) => (review?.finished?.problems ?? []).filter(problem => isBlockingFinding(problem) && groupOf(problem, review!.dismissed) === group).length
  const lost = ({ review }: Reviewed) => review?.finished?.lostBlockers ?? 0
  // Some reviews ask for changes and list no problem, such as those of an older release.
  const asksForChanges = ({ review }: Reviewed) => review?.finished?.result === 'blocked' && !review.finished.problems.some(isBlockingFinding)
  const hadOne = (item: Reviewed) => serious(item, 'open') > 0 || asksForChanges(item)
  const isUnclear = (item: Reviewed) => isCurrent(item) ? !hadOne(item) && (serious(item, 'not checked') > 0 || lost(item) > 0) : hadOne(item) || serious(item, 'not checked') > 0 || lost(item) > 0
  const known = current.filter(item => !isUnclear(item))
  const openOnes = known.filter(hadOne)
  const unclear = merged.filter(isUnclear)
  const openAtMerge = share(known.length, openOnes.length, 'had a review of the last commit', [
    part('Merged with one', openOnes.map(item => row(item))),
    ...(unclear.length > 0 ? [part('We cannot tell', unclear.map(item => row(item, isCurrent(item) ? 'An earlier problem was not checked again.' : 'It had one, and nobody reviewed the last commit.')))] : []),
  ], ['Only pull requests with a review of the last commit count here.'])

  const links = linkMergedChanges(repository, merged.map(({ pull: { number, title, body, mergedAt, mergeCommitSha, headSha } }) => ({ number, title, body, mergedMs: Date.parse(mergedAt!), mergeCommitSha, headSha })))
  const linked = (targets: ReadonlyMap<number, number>) => merged.filter(({ pull }) => targets.has(pull.number)).map(item => row(item, `By #${targets.get(item.pull.number)}.`))
  const reverted = linked(links.revertedTargets)
  const fixed = linked(links.fixForwardTargets).filter(({ number }) => !links.revertedTargets.has(number))
  const laterFix: Stat = { ...share(merged.length, reverted.length + fixed.length, 'merged', [part('Reverted', reverted), part('Fixed later', fixed)], ['We only find a later pull request that names the earlier one. There can be more.']), atLeast: true }

  return { merged: merged.length, reviewed, problems, openAtMerge, laterFix }
}

/** The list and the stats of one repository. */
export function buildRepositoryReport(facts: RepositoryFacts, trust: ReportTrust): RepositoryReport {
  const { repository, complete, since, readAt } = facts
  const all = facts.pulls.filter(({ state }) => state !== 'closed').map((pull): Reviewed => ({ pull, review: findReview(pull, trust), otherApps: otherAppsOf(pull, trust) }))
  const pulls = all.flatMap(({ pull, review }): ListedPull[] => {
    if (!review)
      return []
    const count = (isMatch: (group: ProblemGroup, kind: ReportProblem['kind']) => boolean) => (review.finished?.problems ?? []).filter(problem => isMatch(groupOf(problem, review.dismissed), kindOf(problem))).length
    // An older release counted its problems in the first line only. Later ones count what the comment lost.
    const lost = review.finished?.lostBlockers ?? 0
    return [{
      ...pullLine(pull, review, repository),
      toFix: count((group, kind) => group === 'open' && kind === 'Fix before you merge') + (review.isStored ? 0 : lost),
      toCheck: count((group, kind) => (group === 'open' && kind === 'Not confirmed') || (group === 'not checked' && kind !== 'Smaller problem')) + (review.isStored ? lost : 0),
      optional: count((group, kind) => group === 'open' && kind === 'Smaller problem'),
    }]
  })
  const otherApps = new Map<string, number>()
  const alone = all.filter(({ review }) => !review)
  for (const login of alone.flatMap(item => item.otherApps))
    otherApps.set(login, (otherApps.get(login) ?? 0) + 1)
  return {
    repository,
    complete,
    since,
    readAt,
    pulls: [
      ...pulls.filter(({ state }) => state === 'open').toSorted((a, b) => TONE_ORDER.indexOf(a.tone) - TONE_ORDER.indexOf(b.tone)),
      ...pulls.filter(({ state }) => state === 'merged'),
    ],
    withoutReview: alone.filter(item => item.otherApps.length === 0).length,
    otherApps: [...otherApps].map(([login, count]) => ({ login, pulls: count })),
    stats: buildStats(facts, all),
  }
}
