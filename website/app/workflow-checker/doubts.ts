/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions look like template strings. */
import { LOST_CONDITION, OUTSIDE_TEXT } from './expression.ts'

/** Says in plain words why an answer is "Perhaps". A doubt is the path of a value that the file does not show. */

const REASONS: [RegExp, string | ((match: RegExpExecArray) => string)][] = [
  [/\.labels?\b/i, 'a label'],
  [/^vars\.([\w-]+)/i, match => `the variable \`${match[1]}\``],
  [/^needs\.([\w-]+)/i, match => `the job \`${match[1]}\``],
  [/^steps\b|^failure\(\)|^job\b/i, 'an earlier step'],
  [/^env\.([\w-]+)/i, match => `the value \`${match[1]}\``],
  [/\bbase_ref\b|\.base\.ref\b/i, 'the branch that it goes into'],
  [/\bhead_ref\b|\.head\.ref\b|\.ref(?:_name)?$|\.ref\b/i, 'the name of its branch'],
  [/\.title\b/i, 'its title'],
  [/(?:comment|review)\.body\b/i, 'the words of the comment'],
  [/\.body\b/i, 'its description'],
  [/actor|login|\.user\b|\.sender\b|association/i, 'who does it'],
  [/repository|\.repo\b/i, 'the repository'],
  [/^hashfiles/i, 'the files in the repository'],
  [/changed_files|additions|deletions|commits/i, 'the size of the change'],
]

const SENTENCES: Record<string, string> = {
  'prompt': 'The prompt comes from another step or a setting. When it is empty, Claude does nothing.',
  'allow_fork_prs': 'The value of `allow_fork_prs` is not in this file.',
  'allowed_bots': 'The names in `allowed_bots` are not in this file.',
  'comment.edited': 'It starts only when someone edits a comment.',
  'dependabot secrets': 'Save the login as a Dependabot secret too.',
}

const VAGUE = 'something that this file does not show'

function reasonFor(doubt: string): string {
  for (const [pattern, reason] of REASONS) {
    const match = pattern.exec(doubt)
    if (match)
      return typeof reason === 'string' ? reason : reason(match)
  }
  return VAGUE
}

export function joinWords(words: string[], last = 'and'): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${last} ${words.at(-1)}`
}

export function explain(doubts: string[]): string {
  if (doubts.includes(LOST_CONDITION))
    return 'An `if` line starts with `!` without quotes. YAML drops such a line, so put it in `${{ }}`.'
  if (doubts.includes(OUTSIDE_TEXT))
    return 'An `if` line has text or a line break outside `${{ }}`. GitHub can read that as always true.'
  const environments = [...new Set(doubts.filter(doubt => doubt.startsWith('environment ')).map(doubt => `\`${doubt.slice(12)}\``))]
  const others = doubts.filter(doubt => !SENTENCES[doubt] && !doubt.startsWith('environment '))
  const known = [...new Set(others.map(reasonFor))].sort((a, b) => Number(a === VAGUE) - Number(b === VAGUE))
  // `github.actor == github.repository_owner` is one question about a person.
  const reasons = known.includes('who does it') ? known.filter(reason => reason !== 'the repository') : known
  return [
    reasons.length > 0 && `It depends on ${joinWords(reasons.slice(0, 4))}.`,
    environments.length > 0 && `The job uses the environment ${joinWords(environments)}, which can ask a person to approve first.`,
    ...[...new Set(doubts)].map(doubt => SENTENCES[doubt]),
  ].filter(Boolean).join(' ')
}
