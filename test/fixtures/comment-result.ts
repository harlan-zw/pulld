import { readReviewResult } from '../../src/review-format.ts'

/** The stored result of a posted comment, and whether a person sees a green first line. Tests of an outcome read this, not the words. */
export function resultOf(comment: string | undefined) {
  const { result, flag, value, partial } = readReviewResult(comment ?? '') ?? {}
  return { result, flag, value, partial, green: (comment ?? '').split('\n').find(line => !line.startsWith('<!-- pulld:'))?.startsWith('🟢') === true }
}
