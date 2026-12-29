import { readReviewResult } from '../../src/review-format.ts'

const plain = (text: string) => text.replaceAll(/<!--.*?-->|\*\*|`/g, '').replaceAll(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()

/** The first line of our comment, as a person reads it. */
export function firstLine(comment: string): string {
  return plain(comment.split('\n').find(line => /^[🟢🟡🔴⚪]/u.test(line)) ?? '')
}

/** What contradicts the first line. A person sees only one of them at a time, so all three must agree. */
export function contradictions({ comment, labels, title }: { comment: string, labels: readonly string[], title: string }): string[] {
  const line = firstLine(comment)
  const label = labels.find(name => name.startsWith('pulld:') && name !== 'pulld:auto-merge')
  const result = readReviewResult(comment)?.result
  return [
    ...(line.startsWith('🟢') === (label === 'pulld:ready') ? [] : [`${label} beside "${line}"`]),
    // The label is also for a failed check, and then the line names it.
    ...((line.startsWith('🔴') || line.includes('a check failed')) === (label === 'pulld:blocked') ? [] : [`${label} beside "${line}"`]),
    // Only a check that can still end changes the line later. The title leaves it out.
    ...(line.includes(title.replace(/\.$/, '')) ? [] : [`title "${title}" beside "${line}"`]),
    ...(result === 'ready' && !/^(?:🟢|🟡 No problems (?:found|left)(?: so far\.|, but))/u.test(line) ? [`result "ready" beside "${line}"`] : []),
  ]
}
