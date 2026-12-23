import type { Truth } from './expression.ts'
import type { Mapping } from './workflow.ts'

/**
 * Reads `branches`, `paths` and their `-ignore` forms.
 * Pattern rules: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet
 */

export function listOf(value: unknown): string[] | undefined {
  return value === undefined || value === null ? undefined : [value].flat().map(String)
}

function toPattern(filter: string): RegExp {
  const source = filter.replace(/\\(.)|\*\*|[*?+.()|^$/{}[\]]/g, (mark, escaped: string | undefined) => {
    if (escaped)
      return `\\${escaped}`
    if (mark === '**')
      return '.*'
    if (mark === '*')
      return '[^/]*'
    return '?+[]'.includes(mark) ? mark : `\\${mark}`
  })
  try {
    return new RegExp(`^${source}$`)
  }
  catch {
    // Not a pattern that we can read, so it matches nothing but itself.
    return new RegExp(`^${filter.replace(/[^\w\s]/g, '\\$&')}$`)
  }
}

/** The last pattern that matches decides. A pattern with `!` leaves a name out. */
function accepts(patterns: string[], name: string): boolean {
  return patterns.reduce((answer, pattern) => {
    const isLeftOut = pattern.startsWith('!')
    return toPattern(isLeftOut ? pattern.slice(1) : pattern).test(name) ? !isLeftOut : answer
  }, false)
}

/** `true` for branches that most pull requests go to. */
const MAIN = ['main', 'master']
const SAMPLES = [...MAIN, 'develop', 'dev', 'trunk', 'next', 'feature/one', 'fix-1', 'release/1.0', 'v1.0.0', 'a/b/c']

function examplesOf(patterns: string[]): string[] {
  return patterns.filter(pattern => !pattern.startsWith('!')).map(pattern => pattern.replace(/\\/g, '').replace(/\*+/g, '1').replace(/\[([^\]]+)\]/g, (_, letters: string) => letters[0]!).replace(/[?+]/g, ''))
}

function name(patterns: string[]): string {
  const names = patterns.map(pattern => `\`${pattern}\``)
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
}

export interface FilterAnswer {
  answer: Truth
  /** Sentences that say when, such as "Only for pull requests into `main`." */
  limits: string[]
}

const ALWAYS: FilterAnswer = { answer: 'yes', limits: [] }
const NEVER: FilterAnswer = { answer: 'no', limits: [] }

function readBranches(filter: Mapping, which: string): FilterAnswer {
  const branches = listOf(filter.branches)
  const ignored = listOf(filter['branches-ignore'])
  if (branches) {
    const kept = branches.filter(pattern => !pattern.startsWith('!'))
    const left = branches.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1))
    const samples = [...SAMPLES, ...examplesOf(branches)]
    if (!samples.some(sample => accepts(branches, sample)))
      return NEVER
    if (samples.every(sample => accepts(branches, sample)))
      return ALWAYS
    const isUsual = MAIN.some(branch => accepts(branches, branch)) || kept.some(pattern => !/[*?+[]/.test(pattern))
    const isEvery = kept.some(pattern => pattern === '**' || pattern === '*')
    const limits = [...isEvery ? [] : [`Only ${which} ${name(kept)}.`], ...left.length > 0 ? [`Not ${which} ${name(left)}.`] : []]
    return { answer: isUsual ? 'yes' : 'maybe', limits }
  }
  if (!ignored)
    return ALWAYS
  if (!SAMPLES.some(sample => !accepts(ignored, sample)))
    return NEVER
  return { answer: MAIN.some(branch => accepts(ignored, branch)) ? 'maybe' : 'yes', limits: [`Not ${which} ${name(ignored)}.`] }
}

function readPaths(filter: Mapping): FilterAnswer {
  const paths = listOf(filter.paths)
  const ignored = listOf(filter['paths-ignore'])
  const samples = ['README.md', 'src/index.ts', 'a/b/c.txt', '.github/workflows/ci.yml']
  if (paths) {
    if (![...samples, ...examplesOf(paths)].some(path => accepts(paths, path)))
      return NEVER
    return samples.every(path => accepts(paths, path)) ? ALWAYS : { answer: 'yes', limits: ['Only when certain files change.'] }
  }
  if (!ignored)
    return ALWAYS
  return samples.every(path => accepts(ignored, path)) ? NEVER : { answer: 'yes', limits: ['Not when only certain files change.'] }
}

function combine(...answers: FilterAnswer[]): FilterAnswer {
  if (answers.some(({ answer }) => answer === 'no'))
    return NEVER
  return { answer: answers.some(({ answer }) => answer === 'maybe') ? 'maybe' : 'yes', limits: answers.flatMap(({ limits }) => limits) }
}

/** For a pull request, the branch is the one that it goes into. */
export function readPullRequestFilter(filter: Mapping): FilterAnswer {
  return combine(readBranches(filter, 'for pull requests into'), readPaths(filter))
}

/** For a push, the branch is the one of the pull request itself, and that is rarely main. */
export function readPushFilter(filter: Mapping): FilterAnswer {
  const branches = listOf(filter.branches)
  if (!branches && !filter['branches-ignore'] && (filter.tags || filter['tags-ignore']))
    return NEVER
  if (branches && !branches.some(pattern => /[*?+[]/.test(pattern) && !pattern.startsWith('!')))
    return NEVER
  const ofBranch = readBranches(filter, 'for a push to')
  // A filter that leaves out main still lets the branch of a pull request through.
  const answer = ofBranch.answer === 'no' ? 'no' : branches && ofBranch.limits.length > 0 ? 'maybe' : 'yes'
  return combine({ ...ofBranch, answer }, readPaths(filter))
}
