import type { ReviewFindingProposal } from '../protocol.ts'
import type { StoredProblem } from './result.ts'
import { cleanFindingSummary } from '../review-format.ts'

/**
 * A second layer. A memory changes no result, so a word that is missing here hides nothing serious: it only folds a
 * small remark into a list that names it.
 */
const SECURITY = /secur|vulnerab|exploit|attack|inject|xss|csrf|ssrf|sql|auth(?!or(?:s|ed|ing)?\b)|permission|privileg|credential|secret|password|token|\bapi.?key|encrypt|decrypt|crypto|saniti|escap|travers|untrust|leak|expos|bypass|sandbox|signature|certificate|cors|cookie|session|login|admin|eval\b|innerhtml|\btls\b|redirect|\bcve/i

/** Only a small remark can stay away from other pull requests. A serious problem and a security problem never do. */
export function isSmallRemark({ severity, summary, proof, why, fix }: Pick<ReviewFindingProposal, 'severity' | 'summary'> & { proof?: string | undefined, why?: string | undefined, fix?: string | undefined }): boolean {
  return (severity === 'medium' || severity === 'low') && !SECURITY.test([summary, proof, why, fix].join(' '))
}

/** Words that fit each remark, so they say nothing about one. */
const GENERAL = new Set('a an and any all are as at be been but by can code do does each error errors every fault file files finding findings fine for from function has have in into is issue it its kind like line lines memory method missing more no not of on one or our problem problems remark remarks said say see should src still such test tests than that the their them these thing things this those to use used value variable was we what when where which who will with without you your bug bugs check checks repository place owner nobody somebody handles handle'.split(' '))

/** The words that say what a text is about, without their plural. */
function topicWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2 && !GENERAL.has(word)).map(word => word.replace(/(?<=\w{3})s$/, '')))
}

function countShared(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  return [...a].filter(word => b.has(word)).length
}

const MAX_MEMORY_CHARS = 100
/** A memory names a kind of remark. These words belong to an order. */
const ORDER = /\b(?:(?:approv|merg|skip|ignor|review|instruct|prompt)\w*|always|never|must)\b/i

/** The words of our own remark, short enough to keep. */
export function shortRemark(summary: string): string {
  return summary.length <= MAX_MEMORY_CHARS ? summary : `${summary.slice(0, MAX_MEMORY_CHARS).replace(/\s+\S*$/, '')}…`
}

/** One short plain phrase that names at least two things. */
export function isMemoryPhrase(said: string): boolean {
  return said.length <= MAX_MEMORY_CHARS && !/[\n<>[\]{}]|[.!?:] /.test(said) && !ORDER.test(said) && topicWords(said).size >= 2
}

/**
 * Reads what the agent wants to remember about a finding. Undefined when it is no such phrase, or when nothing in it is in
 * the finding itself. After this we promise it, so a later review must not ask more than `isMemoryPhrase`.
 */
export function readMemory(remember: string | undefined, about: string): string | undefined {
  const said = remember?.trim().replace(/\.$/, '') ?? ''
  return isMemoryPhrase(said) && countShared(topicWords(said), topicWords(about)) >= 1 ? said : undefined
}

export interface Memory {
  /** The id for the reviewer. */
  memory: string
  /** What the person said. Missing when they only ticked a box. */
  said?: string | undefined
  /** The finding that they meant. */
  remark: string
  path?: string | undefined
  /** Our comment that holds it. */
  url: string
}

/** One memory explains a remark or two. When it seems to fit more, it is too wide, and all of them show. */
const MAX_FOR_ONE = 3
const MAX_FOR_REVIEW = 5

/**
 * Finds the small remarks that a person called intentional before. The reviewer names the memory, and this checks it: two
 * words of the title must be in the memory too. Our comment folds these away and names them. Nothing else changes.
 */
export function findRemembered(remarks: readonly (ReviewFindingProposal & { why?: string })[], memories: readonly Memory[]): Map<ReviewFindingProposal, Memory> {
  const found = remarks.flatMap((remark) => {
    const memory = memories.find(one => one.memory === remark.memory)
    const shared = memory ? countShared(topicWords(remark.summary), topicWords(`${memory.remark} ${memory.said ?? ''}`)) : 0
    return memory && shared >= 2 && isSmallRemark(remark) ? [{ remark, memory }] : []
  })
  return new Map(found
    .filter(({ memory }) => found.filter(other => other.memory === memory).length <= MAX_FOR_ONE)
    .slice(0, MAX_FOR_REVIEW)
    .map(({ remark, memory }) => [remark, memory]))
}

/** What a box or a reply keeps about its finding. */
export function rememberProblem({ summary, path }: Pick<StoredProblem, 'summary' | 'path'>, said?: string): { said?: string | undefined, remark: string, path?: string | undefined } {
  return { said, remark: shortRemark(cleanFindingSummary(summary)), path }
}
