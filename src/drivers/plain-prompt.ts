import type { AgentDriver } from './types.ts'

// A prompt is plain text. No agent program may read an @ in it as a file name.
// After an agent program updates, run scripts/check-prompt-text.ts.

// An @ that starts a word: after a space, an opening bracket, or a character outside ASCII.
// Not after a letter or a quote: ana@example.com and '@/components/Card.vue' are common in code.
const AT = String.raw`(?<![^\s\0-\x1F\x7F-\u{10FFFF}([{<>|,:;])[@＠﹫]`
const HIDDEN = String.raw`\p{Default_Ignorable_Code_Point}\0-\x08\x0E-\x1F\x7F`
const PARENT = /[/\\]\.\.(?![.\w])/

const WORD_START = new RegExp(`${AT}+`, 'gu')
// "/", "~", "..", "file:", "C:\" or "\\host\". A name such as @types/node stays inside the workspace.
const OUTSIDE = new RegExp(String.raw`${AT}(?=[${HIDDEN}"'\x60([{<]*(?:/(?![\]-])|~(?!\d)|\.\.(?![.\w])|file:|[a-z]:[/\\]|\\\\[\w.-]+\\))`, 'giu')
const QUOTED = new RegExp(String.raw`${AT}+(?=[${HIDDEN}]*"([^"]*)")`, 'gu')

/**
 * Puts a space after each `@` that points outside the workspace. The space is visible on purpose:
 * a program can drop hidden characters. Diffs, decorators and package names stay as they are.
 */
export function escapeFileMentions(text: string): string {
  const escaped = text.replace(OUTSIDE, '$& ')
  if (!PARENT.test(escaped))
    return escaped
  return escaped
    .replace(QUOTED, (at, path: string) => PARENT.test(path) ? `${at} ` : at)
    .replace(/\S+/g, word => PARENT.test(word) ? word.replace(WORD_START, '$& ') : word)
}

/** Keeps file mentions out of every prompt, also one that an older relay or Action built. */
export function withPlainPrompts(driver: AgentDriver): AgentDriver {
  return {
    ...driver,
    run(ctx) {
      const userPrompt = escapeFileMentions(ctx.userPrompt)
      return driver.run(userPrompt === ctx.userPrompt
        ? ctx
        : { ...ctx, userPrompt: `${userPrompt}\n\nSome @ signs above have a space after them. The original text does not have that space.` })
    },
    resume: (ctx, sessionId, feedback) => driver.resume(ctx, sessionId, {
      ...feedback,
      outputTail: escapeFileMentions(feedback.outputTail),
      ...(feedback.priorFailures
        ? { priorFailures: feedback.priorFailures.map(prior => ({ ...prior, summary: escapeFileMentions(prior.summary) })) }
        : {}),
    }),
  }
}
