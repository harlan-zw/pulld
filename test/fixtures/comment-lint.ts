/** The rules for every text that a person reads. The design work of December 2026 wrote them. */
const BANNED = [
  [/\b(?:Delicate|Blocked|Ready|Dismissal|Deferred|Skipped|Contained|Reviewable|Sensitive)\b/, 'old result word'],
  [/\bV\d{1,3}\b|\b\d{1,3}%|\b\d\/5\b|\b[WCE]\/?V?=/, 'private score'],
  [/\b(?:agy|http|daemon|lane|relay|plane|snapshot|E2EE|OIDC|bwrap|pool|agent provider|backend|worker|proposal|floor|preset)\b/i, 'inside word'],
  [/\b(?:protected|sensitive) path\b|human review|follow-up/i, 'inside word'],
  [/[—–]| - /, 'dash'],
  [/\b(?:Oops|Uh oh|Sorry|please note)\b/i, 'filler'],
] as const

const FIRST_LINE = /^(?:🟢 \*\*(?:(?:No (?:new )?problems found|No important problems found\. Claude left out smaller ones|Fixed\. No problems left)\.(?: \d+ optional notes?\.)?|(?:No blocking problems found|Fixed\. No blocking problems left)\. \d+ smaller problems?\.)\*\*|🟡 \*\*(?:Please .+|No (?:important |new |blocking )?problems (?:found|left)(?:, but (?:a check failed|no test ran|we could not read your checks)\.(?: Claude left out smaller ones\.)?| so far\.(?: Claude left out smaller ones\.)? Checks are still running\.|\.(?: Claude left out smaller ones\.)? Look at your checks before you merge\.))\*\*|🔴 \*\*(?:Fix \d+ problems? before you merge|Please check that you want this change)\.\*\*|⚪ \*\*(?:Not reviewed|Reviewing now).+\*\*)$/u

/** What a reader sees before they open anything. Code, links and the label are not prose. */
function visible(text: string): string {
  return text
    .replaceAll(/^<!--.*-->\n/gm, '')
    .replaceAll(/<!--.*?-->/g, '')
    .replaceAll(/<details><summary>(.*?)<\/summary>.*?<\/details>/gs, '$1.')
    .replaceAll(/<sub>.*?<\/sub>/gs, '')
    .replaceAll(/\]\([^)]*\)/g, ']')
}

const countWords = (text: string) => text.match(/[\p{L}\p{N}][\p{L}\p{N}'’./:_-]*/gu)?.length ?? 0

export function lintReviewText(raw: string, kind: 'comment' | 'terminal'): string[] {
  const text = visible(raw).trim()
  const faults: string[] = []
  const prose = text
    .replaceAll(/`[^`]*`/g, 'code')
    .replaceAll(/https?:\/\/\S+/g, 'link')
    .replaceAll(/^\s*\$.*$|npx pulldemon.*$|PULLD_\S.*$|^ {4}\S.*$/gm, '')
  for (const [pattern, why] of BANNED) {
    const hit = pattern.exec(prose)
    if (hit)
      faults.push(`${why}: "${hit[0]}"`)
  }
  const first = text.split('\n')[0]!
  if (kind === 'comment' && !FIRST_LINE.test(first))
    faults.push(`first line is not an approved result: "${first}"`)
  // The terminal wraps its lines, so only an empty line ends a paragraph there.
  const breaks = kind === 'comment' ? /(?<=[.?!](?:\*\*)?)\s+|\n+/ : /(?<=[.?!])\s+|\n\s*\n/
  for (const sentence of prose.split(breaks)) {
    if (countWords(sentence) > 20)
      faults.push(`over 20 words: "${sentence.replaceAll(/\s+/g, ' ').trim()}"`)
  }
  const problems = Number(/(?:Fix|check) (\d+) (?:possible )?problem/.exec(first)?.[1] ?? 0)
  const earlier = text.match(/Not checked on this commit: /g)?.length ?? 0
  const smaller = first.includes('smaller problems below') ? 3 : Math.min(3, Number(/(\d+) smaller problem/.exec(first)?.[1] ?? 0))
  const limit = 60 + (problems + smaller) * 45 + earlier * 20
  if (countWords(text) > limit)
    faults.push(`${countWords(text)} words, limit ${limit}`)
  if (first.startsWith('⚪') && !first.includes('Reviewing now') && !/will not block your merge|check fails until a review finishes/.test(text))
    faults.push('does not say whether it blocks the merge')
  return faults
}

/** Says that a problem is fixed. "We could not tell if this is fixed" and what must happen first are no claims. */
export const CLAIMS_FIXED = /\bfixed\b(?<!could not tell if this is fixed|when these problems are fixed|until both are fixed|every earlier problem is fixed|when the problem is fixed)/i
