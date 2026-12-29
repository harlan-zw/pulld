import { isTestFilePath } from '../presets/merge-risk.ts'
import { isGeneratedPath, splitDiffFiles } from '../review-diff.ts'

export interface FileToRead {
  path: string
  line?: number
  reason: string
}

interface ChangedLine {
  kind: 'added' | 'removed'
  /** The line in the new file. A removed line points at the place where it was. */
  line: number
  text: string
  /** The nearest YAML key above it with less indentation. */
  under: string
}

type Reason = string | undefined
interface Rule {
  file: RegExp
  /** Files where the words mean nothing special. */
  not?: RegExp
  test: (line: ChangedLine, all: readonly ChangedLine[]) => Reason
}

const has = (lines: readonly ChangedLine[], kind: ChangedLine['kind'], pattern: RegExp) => lines.some(line => line.kind === kind && pattern.test(line.text))
const added = (pattern: RegExp, reason: string) => ({ kind, text }: ChangedLine): Reason => kind === 'added' && pattern.test(text) ? reason : undefined
const removed = (pattern: RegExp, reason: string) => ({ kind, text }: ChangedLine): Reason => kind === 'removed' && pattern.test(text) ? reason : undefined
const either = (pattern: RegExp, reason: string) => ({ text }: ChangedLine): Reason => pattern.test(text) ? reason : undefined
/** A line that does something. Imports, brackets and types do not. */
const statement = (reason: string) => ({ text }: ChangedLine): Reason => /[a-z]/i.test(text) && !/^\s*(?:import|export (?:type|interface|\*)|type|interface|from|use|require)\b/.test(text) ? reason : undefined
const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

const PROSE = /\.(?:mdx?|markdown|txt|rst|adoc)$/i
const CI = /(?:^|\/)(?:\.github\/workflows\/[^/]+|action|\.gitlab-ci)\.ya?ml$/
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kt|cs|php|swift|ex|exs|sql)$/
/** Server code by name. A page that only looks different is not sign-in code. */
const SIGN_IN = /(?:^|\/)(?:o?auth\/.+|[^/]*(?:oauth|login|sign-?in|password)[^/]*|auth)\.(?:[cm]?[jt]s|py|rb|go|rs|java|kt|cs|php|ex|exs)$/i
const PAYMENT = /(?:^|\/)(?!git)[^/]*(?:checkout|payment|billing|invoice|stripe)[^/]*\.(?:[cm]?[jt]s|py|rb|go|rs|java|kt|cs|php|ex|exs)$/i
const MIGRATION = /(?:^|\/)(?:migrations?|drizzle)\/|\.sql$/

/** Four kinds of change, most dangerous first. Nothing else asks a person to read a file. */
const RULES: readonly Rule[] = [
  // 1. Who or what can act in CI.
  { file: CI, test: ({ kind, text }) => {
    const scope = /^\s*(?:permissions:\s*)?['"]?([\w-]+)['"]?:\s*write(?:-all)?\s*$/.exec(text)?.[1]
    return kind !== 'added' || !scope ? undefined : /write-all/.test(text) ? 'It gives CI write access to everything.' : `It gives CI write access to \`${scope}\`.`
  } },
  { file: CI, test: ({ kind, text }, all) => kind === 'removed' && /^\s*permissions:/.test(text) && !has(all, 'added', /^\s*permissions:/) ? 'It removes the limits on what CI may do.' : undefined },
  { file: CI, test: added(/^\s*['"]?(?:pull_request_target|workflow_run|issue_comment|issues|discussion|discussion_comment|fork)['"]?:/, 'People outside this repository can now start this workflow.') },
  { file: CI, test: removed(/author_association|head\.repo\b|github\.(?:triggering_)?actor\b|sender\.login/, 'It changes who can start this workflow.') },
  { file: CI, test: added(/^\s*secrets:\s*inherit\b/, 'It gives CI every secret of this repository.') },
  { file: CI, test: ({ kind, text }, all) => {
    const secret = [...text.matchAll(/\bsecrets\.([\w-]+)/g)].map(match => match[1]!).find(name => name !== 'GITHUB_TOKEN' && !has(all, 'removed', new RegExp(`\\bsecrets\\.${escape(name)}(?![\\w-])`)))
    return kind === 'added' && secret ? `It gives CI the secret \`${secret}\`.` : undefined
  } },
  { file: CI, test: ({ kind, text }, all) => {
    const action = /^\s*(?:-\s*)?uses:\s*['"]?([\w.-]+\/[\w.-]+)(?:\/[^@]*)?@/.exec(text)?.[1]
    return kind === 'added' && action && !/^(?:actions|github)\//.test(action) && !has(all, 'removed', new RegExp(`uses:\\s*['"]?${escape(action)}[^@]*@`))
      ? `It lets CI run code from \`${action}\`.`
      : undefined
  } },
  { file: CI, test: added(/\b(?:npm|pnpm|yarn|bun|cargo) publish\b|\btwine upload\b|\bdocker push\b/, 'It publishes from CI.') },
  // 2. Login, permission, signing and payment code.
  { file: CODE, test: either(/\b(?:is_?admin|require_?auth|has_?permission|check_?permission|can_?access|authorize)\w*\s*\(/i, 'It changes who may do what.') },
  { file: CODE, test: either(/\b(?:timingSafeEqual|createHmac|createSign|createVerify|verifySignature|jwt\.(?:sign|verify|decode)|crypto\.subtle\.(?:sign|verify))\b/, 'It changes how something is signed or verified.') },
  { file: CODE, test: either(/\bhttpOnly\b|\b(?:bcrypt|argon2|scrypt|pbkdf2)\w*\b|\b(?:setUserSession|clearUserSession|signIn|signOut|logIn|logOut)\w*\s*\(/i, 'It changes how people sign in.') },
  { file: CODE, test: either(/\bstripe\.\w+|\b(?:paymentIntents?|createCheckout\w*|refunds?\.create|charges\.create)\b/, 'It changes code that takes payments.') },
  { file: SIGN_IN, test: statement('It changes how people sign in.') },
  { file: PAYMENT, test: statement('It changes code that takes payments.') },
  // 3. Stored data.
  { file: MIGRATION, test: added(/\bdrop\s+(?:table|column|database|schema)\b|\btruncate\b|\bdelete\s+from\b/i, 'It deletes stored data.') },
  { file: MIGRATION, test: added(/^\s*update\s+\S+\s+set\b|\brename\s+(?:to|column)\b/i, 'It rewrites stored data.') },
  // 4. Scripts that run on install.
  { file: /(?:^|\/)package\.json$/, test: added(/^\s*"(?:preinstall|install|postinstall|prepare)"\s*:/, 'It adds a script that runs on install.') },
  { file: /(?:^|\/)(?:pnpm-workspace\.yaml|package\.json)$/, test: ({ kind, text, under }) =>
    kind === 'added' && /^['"]?(?:onlyBuiltDependencies|allowBuilds|trustedDependencies)\b/.test(under) && !/false\s*$/.test(text) ? 'It lets a package run a script on install.' : undefined },
]

function isComment(text: string): boolean {
  return /^\s*(?:#|\/\/|\/\*|\*|<!--|--\s)/.test(text)
}

/** The lines whose meaning changed. Comments, moved lines and new indentation do not count. */
function changedLines(section: string): ChangedLine[] {
  const lines: ChangedLine[] = []
  const parents: { indent: number, key: string }[] = []
  let line = 0
  for (const raw of section.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw)
    if (hunk) {
      line = Number(hunk[1])
      parents.length = 0
      continue
    }
    if (!line || !/^[ +-]/.test(raw))
      continue
    const text = raw.slice(1)
    const indent = text.search(/\S/)
    if (indent >= 0) {
      while (parents.length > 0 && parents.at(-1)!.indent >= indent)
        parents.pop()
      if (raw[0] !== ' ' && !isComment(text))
        lines.push({ kind: raw[0] === '+' ? 'added' : 'removed', line, text, under: parents.at(-1)?.key ?? '' })
      if (/^\s*['"]?[\w-]+['"]?:/.test(text))
        parents.push({ indent, key: text.trim() })
    }
    if (raw[0] !== '-')
      line++
  }
  const same = (a: ChangedLine, b: ChangedLine) => a.kind !== b.kind && a.text.replaceAll(/\s+/g, '') === b.text.replaceAll(/\s+/g, '')
  return lines.filter(one => !lines.some(other => same(one, other)))
}

/** The one file that a person should read before a merge, with one reason. Most changes have none. */
export function fileToRead(diff: string): FileToRead | undefined {
  const files = splitDiffFiles(diff)
    .flatMap(({ path, section }) => path && !isTestFilePath(path) && !PROSE.test(path) && !isGeneratedPath(path) ? [{ path, lines: changedLines(section) }] : [])
  for (const rule of RULES) {
    for (const { path, lines } of files) {
      if (!rule.file.test(path))
        continue
      for (const line of lines) {
        const reason = rule.test(line, lines)
        if (reason)
          return { path, line: line.line, reason }
      }
    }
  }
}
