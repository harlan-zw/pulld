/** The line of our own review prompt that asks for the answer. A repository with its own prompt does not have it. */
export const REVIEW_ANSWER_RULE = 'Emit a structured post_review proposal with evidence-backed findings (summary, proof, fix, severity, confidence, path, line, scope), plus value (0 to 100), valueSignals (impact, craft, proof), visionFit, and scopeFit.'

const FIND_FIRST = [
  'Find the bugs first. Judge the change as a whole only after that.',
  'Read the whole patch. For each function, query, type or setting that changed, read all of it in the source. Then read the code that calls it and the code that it calls.',
  'Ask of each one: What does it do with input that is empty, missing, repeated, very large or out of order? What stays behind when a step fails halfway, or when two calls run at once? Which caller still expects the old behavior? Which similar place needs the same change and did not get it? Does a changed text, type or test promise something that the code does not do?',
  'Note each suspected defect, then try to prove it wrong in the code. Report every one that survives, also when it needs unusual input. A defect that you leave out costs the author another review, or ships.',
].join(' ')

/**
 * Tells Claude how to look for bugs before it scores the change. Without this, later reviews find what the first one missed.
 * Only for Claude: with the same text, Codex reported four times as many remarks that are not worth a fix.
 */
export function withReadingMethod(prompt: string): string {
  return prompt.replace(REVIEW_ANSWER_RULE, `${FIND_FIRST} ${REVIEW_ANSWER_RULE}`)
}
