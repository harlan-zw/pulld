import type { NextStep } from './local-review.ts'
import type { OnboardExecFn, OnboardExecOptions } from './onboard.ts'
import process from 'node:process'
import { GIT_DIFF_NAMES } from './git-diff.ts'
import { githubObject } from './github-auth.ts'
import { detectDefaultBaseRef, formatNextStep, hasCommit, NO_COMMIT_STEP, readOriginRepository, resolveGitRepoRoot } from './local-review.ts'

const REVIEW = 'npx pulldemon review'
/** Compares with the last commit, for a project without a main branch. */
const REVIEW_EDITS = 'npx pulldemon review --base HEAD'
/** Nobody asked for this request, so nobody should wait for it. */
const GITHUB_TIMEOUT_MS = 5000

interface Project {
  exec: OnboardExecFn
  cwd: string
}

/** Runs a read-only command. Returns undefined when it cannot run. */
async function read({ exec, cwd }: Project, command: string, args: string[], options: OnboardExecOptions = {}) {
  return Promise.resolve().then(() => exec(command, args, { ...options, cwd })).catch(() => undefined)
}

/** Removes terminal codes, because a title is text from GitHub. */
function plainTitle(title: string): string {
  const plain = title.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  return plain.length > 60 ? `${plain.slice(0, 59)}…` : plain
}

/** Any other host is not GitHub, or not one that this person named as GitHub. */
function isGitHubHost(hostname: string): boolean {
  return hostname === 'github.com' || hostname.endsWith('.ghe.com') || hostname === process.env.GH_HOST?.trim().toLowerCase()
}

/** Finds a pull request that this person's own login may review: theirs, and not from a fork. */
async function findOwnPullRequest(project: Project): Promise<{ number: number, title: string } | undefined> {
  const origin = await readOriginRepository(project.exec, project.cwd)
  if (!origin || (origin.hostname && !isGitHubHost(origin.hostname)))
    return undefined
  const repository = origin.hostname ? `${origin.hostname}/${origin.repository}` : origin.repository
  const listed = await read(project, 'gh', ['pr', 'list', '-R', repository, '--author', '@me', '--state', 'open', '--limit', '20', '--json', 'number,title,isCrossRepository'], { timeoutMs: GITHUB_TIMEOUT_MS })
  if (listed?.exitCode !== 0)
    return undefined
  let pullRequests: unknown
  try {
    pullRequests = JSON.parse(listed.stdout)
  }
  catch {
    return undefined
  }
  const own = (Array.isArray(pullRequests) ? pullRequests : [])
    .map(githubObject)
    .find(pullRequest => pullRequest?.isCrossRepository === false && Number.isSafeInteger(pullRequest.number))
  return own ? { number: Number(own.number), title: plainTitle(String(own.title ?? '')) } : undefined
}

/** Finds the next useful command for a project without changes. It asks GitHub CLI, and falls back to Git. */
export async function findNextStep({ exec, cwd }: Project): Promise<NextStep> {
  // Git lists only the new files below the folder where it runs.
  const { root } = await resolveGitRepoRoot(exec, cwd)
  const project = { exec, cwd: root ?? cwd }
  const review = await detectDefaultBaseRef(exec, project.cwd) ? REVIEW : REVIEW_EDITS

  const untracked = await read(project, 'git', ['ls-files', '--others', '--exclude-standard', '-z'])
  const newFiles = untracked?.exitCode === 0 ? untracked.stdout.split('\0').filter(Boolean).length : 0
  if (newFiles === 1)
    return { text: '1 new file is not in Git yet. Run git add on it, then review it:', command: review }
  if (newFiles > 1)
    return { text: `${newFiles} new files are not in Git yet. Run git add on them, then review them:`, command: review }

  const pullRequest = await findOwnPullRequest(project)
  if (pullRequest)
    return { text: `Review your newest open pull request, #${pullRequest.number}, "${pullRequest.title}":`, command: `${REVIEW} --pr ${pullRequest.number}` }
  const previous = await read(project, 'git', ['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'])
  return previous?.exitCode === 0
    ? { text: 'Review your latest commit:', command: `${REVIEW} --base HEAD~1` }
    : { text: 'Change a file, then review it:', command: review }
}

/** Git also fails for two branches without a common commit. A review can compare those, so only 0 means no changes. */
async function hasChanges(project: Project, base: string | undefined): Promise<boolean> {
  for (const range of [...(base ? [`${base}...HEAD`] : []), 'HEAD']) {
    if ((await read(project, 'git', [...GIT_DIFF_NAMES, '--quiet', range]))?.exitCode !== 0)
      return true
  }
  return false
}

async function findFirstStep({ exec, cwd }: Project): Promise<NextStep> {
  const { root, isBare, problem } = await resolveGitRepoRoot(exec, cwd)
  if (isBare)
    return { text: 'This is a bare Git repository. Create a worktree of your branch. Then review your changes there:', command: REVIEW }
  if (problem)
    return problem
  const project = { exec, cwd: root ?? cwd }
  const base = await detectDefaultBaseRef(exec, project.cwd)
  if (!base && !await hasCommit(exec, project.cwd))
    return NO_COMMIT_STEP
  return await hasChanges(project, base)
    ? { text: 'Review your changes:', command: base ? REVIEW : REVIEW_EDITS }
    : findNextStep(project)
}

/** What a person sees when they type only the name of the program. It starts no agent. */
export async function startScreen(project: Project): Promise<string> {
  return `Pulldemon reviews code changes with the AI tools on your machine.\n\n${formatNextStep(await findFirstStep(project))}\n\nAll commands: npx pulldemon --help\n`
}
