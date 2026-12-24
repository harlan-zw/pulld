import type { Result, TaskFailure } from './types.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { withExplicitGitFolders } from './git-folders.ts'
import { isProtectedPath, matchesGlob } from './profile.ts'
import { projectGitArgs, withMachinePath } from './project-git.ts'
import { plainText } from './terminal-text.ts'
import { err, ok } from './types.ts'

const MAX_PATHS_PER_GROUP = 8
const SHOWN_NAMES = 2

export interface CostlyPath {
  /** One file, or a whole folder. Safe to print, and it still matches a file with a strange name. */
  glob: string
  /** What is in the folder. Empty for one file. */
  files: string[]
}

export interface CostlyGroup {
  name: string
  paths: CostlyPath[]
  /** How many more paths look costly. They are not in the list. */
  left: number
}

/**
 * `marked`: a flag said yes. `accepted` and `declined`: a person answered.
 * `offered`: setup can still add the marks. `by_hand`: only the person can add them now.
 */
export type CostlyStatus = 'marked' | 'accepted' | 'declined' | 'offered' | 'by_hand'

export type CostlyFiles
  = | { _tag: 'NotRead', reason: string }
    | { _tag: 'Found', groups: CostlyGroup[], status: CostlyStatus }

interface Subject {
  name: string
  /** These words say enough in any name, such as `create-stripe-customer`. */
  always?: RegExp
  /** These words count only in a name of one or two words. `reset-password-email-form` is about something smaller. */
  short?: RegExp
  /** The path must look like this too, because the words alone have other meanings. */
  place?: RegExp
}

const SUBJECTS: readonly Subject[] = [
  {
    name: 'Login and secrets',
    always: /^(?:auth|authn|authz|authentication|authorization|oauth|oidc|saml|jwt|jwks?|csrf|xsrf|webauthn|passkeys?|mfa|totp|2fa|twofactor|privatekey)$/,
    short: /^(?:login|signin|sso|sessions?|passwords?|credentials?|secrets?|apikeys?|crypto|encryption)$/,
  },
  {
    name: 'Payment',
    always: /^(?:stripe|paypal|braintree|adyen)$/,
    short: /^(?:payments?|billing|checkout|invoices?|refunds?|payouts?)$/,
  },
  // Only a script. `src/pages/release.ts` can be a page about a release.
  { name: 'Release', always: /^(?:release|publish|deploy)$/, place: /^[^/]+$|(?:^|\/)(?:scripts?|build|tools?|bin|ci)\/[^/]+$/ },
  // The built-in list knows `migrations`. Rails and others use these names for the same thing.
  { name: 'Database changes', short: /^(?:migrate|migration)$/, place: /(?:^|\/)(?:db|database)\// },
]

const CODE_FILE = /(?<!\.d)\.(?:[cm]?[jt]s|py|rb|go|rs|php|java|kts?|cs|cc?|cpp|swift|dart|exs?|scala|sh)$|(?:^|\/)(?:bin|scripts?)\/[\w-]+$/i
/** Tests, docs, examples, translations, built files and parts of a screen. */
const HARMLESS = /^(?:tests?|testing|specs?|e2e|cypress|playwright|mocks?|fixtures?|bench|benchmarks?|docs?|examples?|demos?|samples?|playgrounds?|story|stories|storybook|i18n|locales?|lang|translations|types|dist|vendor|generated|public|static|assets|icons?|components?|templates?)$/

function wordsOf(name: string): string[] {
  return name.replace(/(?<=.)\.\w+$/, '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean)
}

function findSubject(path: string): Subject | undefined {
  const words = wordsOf(path.slice(path.lastIndexOf('/') + 1))
  // `PayPal`, `sign-in` and `api_key` are one word each.
  const all = [...words, ...words.slice(1).map((word, index) => `${words[index]}${word}`)]
  return SUBJECTS.find(({ always, short, place }) => (!place || place.test(path))
    && all.some(word => always?.test(word) || (words.length <= 2 && short?.test(word))))
}

/** Other people choose file names. `?` stands for one character, so the glob still matches the file. */
function plainGlob(path: string): string {
  return path.replace(/^\s|[\p{C}\p{Zl}\p{Zp}*]/gu, character => '?'.repeat(character.length))
}

/**
 * Finds files that look costly to get wrong, by their names alone. Leaves out what the rules mark already,
 * so a suggestion can only add protection. Expects paths from the root of the repository.
 */
export function findCostlyFiles(files: readonly string[], rules: { sensitivePaths: readonly string[], protectedPaths?: readonly string[] }): CostlyGroup[] {
  const found = new Map<string, CostlyPath & { subject: Subject }>()
  for (const file of files) {
    const folders = file.split('/')
    if (!CODE_FILE.test(file) || folders.some(name => wordsOf(name).some(word => HARMLESS.test(word)))
      || isProtectedPath(file, rules.protectedPaths) || rules.sensitivePaths.some(pattern => matchesGlob(file, pattern))) {
      continue
    }
    // The first folder that names a subject covers everything below it.
    const path = folders.map((_, index) => folders.slice(0, index + 1).join('/')).find(findSubject)
    if (path === undefined)
      continue
    const glob = path === file ? plainGlob(file) : `${plainGlob(path)}/**`
    const entry = found.get(glob) ?? { glob, files: [], subject: findSubject(path)! }
    if (path !== file)
      entry.files.push(plainGlob(file.slice(path.length + 1)))
    found.set(glob, entry)
  }
  // A whole folder says more than one file, and a short path more than a deep one.
  const rank = ({ glob, files }: CostlyPath) => (files.length > 0 ? 0 : 1000) + glob.split('/').length
  const sorted = [...found.values()].sort((left, right) => rank(left) - rank(right))
  return SUBJECTS.map((subject) => {
    const paths = sorted.filter(entry => entry.subject === subject).map(({ glob, files }) => ({ glob, files }))
    return { name: subject.name, paths: paths.slice(0, MAX_PATHS_PER_GROUP), left: Math.max(0, paths.length - MAX_PATHS_PER_GROUP) }
  }).filter(({ paths }) => paths.length > 0)
}

/** Lists the files that Git tracks in a folder. Runs no program of the project. */
export async function listTrackedFiles(dir: string): Promise<Result<string[], TaskFailure>> {
  return promisify(execFile)('git', projectGitArgs(['ls-files', '-z']), {
    cwd: dir,
    env: withExplicitGitFolders(withMachinePath(process.env)),
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  }).then(({ stdout }) => ok(stdout.split('\0').filter(Boolean)), (error: Error & { stderr?: string }) => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Git cannot list the files in ${dir}. ${plainText((error.stderr?.trim() || error.message).split('\n')[0]!)}`,
  }))
}

/** `screen` and `copy` show names of files too. `copy` and `file` are lines for `.pulld.yaml`. */
function listPaths(groups: readonly CostlyGroup[], place: 'screen' | 'copy' | 'file'): string[] {
  const mark = place === 'screen' ? '' : '# '
  return groups.flatMap(({ name, paths, left }) => [
    `${place === 'screen' ? '  ' : '    '}${mark}${name}`,
    ...paths.map(({ glob, files }) => {
      const more = files.length - SHOWN_NAMES
      const names = `${files.slice(0, SHOWN_NAMES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
      const line = place === 'screen' ? glob : `- '${glob.replaceAll('\'', '\'\'')}'`
      return `    ${line}${place === 'file' || !names ? '' : ` ${mark}(${names})`}`
    }),
    ...(left > 0 && place !== 'file' ? [`    ${mark}${left} more ${left === 1 ? 'path is' : 'paths are'} not in this list.`] : []),
  ])
}

/** The marks as lines for `.pulld.yaml`. */
export function formatSensitivePaths(groups: readonly CostlyGroup[], place: 'copy' | 'file' = 'file'): string {
  return `${['mergeRisk:', '  sensitivePaths:', ...listPaths(groups, place)].join('\n')}\n`
}

/** One section of the setup screen. It never asks, so another section can stand beside it before one question. */
export function formatCostlyFiles(costly: CostlyFiles, reviewOnly = false): string {
  if (costly._tag === 'NotRead')
    return `Costly files: not checked. ${costly.reason}\n`
  const { groups, status } = costly
  if (groups.length === 0)
    return 'Costly files: none found by name, except the ones that Pulldemon marks already.\n'
  if (status === 'accepted')
    return 'Costly files: marked as sensitive in .pulld.yaml. The marks count when that file is on your default branch.\n'
  if (status === 'declined')
    return 'Costly files: not marked. You can add them to mergeRisk.sensitivePaths in .pulld.yaml later.\n'

  const effect = reviewOnly
    ? 'With this setup, Pulldemon never says Ready and never merges. A mark only names the file as a reason to look.'
    : 'If a change touches a marked file, Pulldemon never says Ready and never turns on auto-merge.'
  if (status === 'by_hand')
    return `Costly files that Pulldemon does not mark yet. To mark them, add these paths to .pulld.yaml on your default branch:\n\n${formatSensitivePaths(groups, 'copy')}\n${effect}\n`
  const title = status === 'marked' ? 'Costly files that this setup marks as sensitive in .pulld.yaml:' : 'Costly files that Pulldemon does not mark yet:'
  return `${[title, ...listPaths(groups, 'screen'), effect].join('\n')}\n`
}
