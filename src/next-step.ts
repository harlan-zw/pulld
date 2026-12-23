import type { OnboardExecFn } from './onboard.ts'
import { GIT_DIFF_NAMES } from './git-diff.ts'
import { githubObject } from './github-auth.ts'
import { detectDefaultBaseRef, detectOriginRepository, resolveGitRepoRoot } from './local-review.ts'

/** The one thing to do next, for a person who has nothing to review. */
export interface NextStep {
  /** A fact that explains why the review found nothing. */
  note?: string
  text: string
  command: string
}

interface Project {
  exec: OnboardExecFn
  cwd: string
}

/** Runs a read-only command. Returns undefined when it cannot run. */
async function read({ exec, cwd }: Project, command: string, args: string[]) {
  return Promise.resolve().then(() => exec(command, args, { cwd })).catch(() => undefined)
}

/** Removes terminal codes, because a title is text from GitHub. */
function plainTitle(title: string): string {
  const plain = title.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  return plain.length > 60 ? `${plain.slice(0, 59)}…` : plain
}

/** Finds a pull request that this person's own login may review: theirs, and not from a fork. */
async function findOwnPullRequest(project: Project): Promise<{ number: number, title: string } | undefined> {
  const origin = await detectOriginRepository(project.exec, project.cwd)
  if (!origin)
    return undefined
  const repository = origin.hostname ? `${origin.hostname}/${origin.repository}` : origin.repository
  const listed = await read(project, 'gh', ['pr', 'list', '-R', repository, '--author', '@me', '--state', 'open', '--limit', '20', '--json', 'number,title,isCrossRepository'])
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
export async function findNextStep(project: Project): Promise<NextStep> {
  const untracked = await read(project, 'git', ['ls-files', '--others', '--exclude-standard', '-z'])
  const newFiles = untracked?.exitCode === 0 ? untracked.stdout.split('\0').filter(Boolean).length : 0
  const note = newFiles > 0
    ? { note: `${newFiles === 1 ? '1 new file is' : `${newFiles} new files are`} not in Git yet. Run git add first to include ${newFiles === 1 ? 'it' : 'them'}.` }
    : {}

  const pullRequest = await findOwnPullRequest(project)
  if (pullRequest)
    return { ...note, text: `Review your newest open pull request, #${pullRequest.number}, "${pullRequest.title}":`, command: `npx pulldemon review --pr ${pullRequest.number}` }
  const previous = await read(project, 'git', ['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'])
  if (previous?.exitCode === 0)
    return { ...note, text: 'Review your latest commit:', command: 'npx pulldemon review --base HEAD~1' }
  return newFiles > 0
    ? { text: 'Run git add on your new files, then review them:', command: 'npx pulldemon review' }
    : { text: 'Change a file, then review it:', command: 'npx pulldemon review' }
}

async function hasChanges(project: Project): Promise<boolean> {
  const base = await detectDefaultBaseRef(project.exec, project.cwd)
  // Without a base branch, the review itself explains what is missing.
  if (!base)
    return true
  for (const range of [`${base}...HEAD`, 'HEAD']) {
    if ((await read(project, 'git', [...GIT_DIFF_NAMES, '--quiet', range]))?.exitCode === 1)
      return true
  }
  return false
}

export function formatNextStep(step: NextStep): string {
  return `${step.note ? `${step.note}\n\n` : ''}${step.text}\n  ${step.command}\n`
}

/** What a person sees when they type only the name of the program. It starts no agent. */
export async function startScreen(project: Project): Promise<string> {
  const review = 'npx pulldemon review'
  const { root, isBare } = await resolveGitRepoRoot(project.exec, project.cwd)
  const step = isBare
    ? { text: 'This is a bare Git repository. Create a worktree of your branch. Then review your changes there:', command: review }
    : root === undefined
      ? { text: 'Go to your project folder. Then review your changes:', command: review }
      : await hasChanges(project)
        ? { text: 'Review your changes:', command: review }
        : await findNextStep(project)
  return `Pulldemon reviews code changes with the AI tools on your machine.\n\n${formatNextStep(step)}\nAll commands: npx pulldemon --help\n`
}
