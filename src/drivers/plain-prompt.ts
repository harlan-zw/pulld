import type { AgentDriver } from './types.ts'

// A prompt is plain text. No agent program may read an @ in it as a file name.
// After an agent program updates, run scripts/check-prompt-text.ts.

/** Built on first use, so a bundle that never writes a prompt, such as the Action, leaves the rules out. */
function mentionRules() {
  // An @ that starts a word: after a space, an opening bracket, or a character outside ASCII.
  // Not after a letter or a quote: ana@example.com and '@/components/Card.vue' are common in code.
  // Not after another @, so a long run is read once.
  const at = String.raw`(?<![^\s\0-\x1F\x7F-\u{10FFFF}([{<>|,:;]|[\uFF20\uFE6B])[@\uFF20\uFE6B]`
  const hidden = String.raw`\p{Default_Ignorable_Code_Point}\0-\x08\x0E-\x1F\x7F`
  // "/", "~", "..", "file:/", "C:\" or "\\host\". A name such as @types/node stays as it is.
  const path = String.raw`(?:/(?![\]-])|~(?!\d)|\.\.(?![.\w])|file:[/\\.~]|[a-z]:[/\\]|\\\\[\w.-]+\\)`
  const parent = /[/\\]\.\.(?![.\w])/

  const wordStart = new RegExp(`${at}+`, 'gu')
  const beforePath = new RegExp(String.raw`${at}(?=[${hidden}"'\x60([{<]*${path})`, 'giu')
  const beforeQuote = new RegExp(String.raw`${at}+(?=[${hidden}]*"([^"]*)")`, 'gu')
  const quotedPath = new RegExp(String.raw`^[\s${hidden}]*${path}`, 'iu')
  return { wordStart, beforePath, beforeQuote, quotedPath, parent }
}

let rules: ReturnType<typeof mentionRules> | undefined

/**
 * Puts a space after an `@` that is not part of code or a name. The space is visible on purpose:
 * a program can drop hidden characters. Diffs, decorators and package names stay as they are.
 */
export function escapeFileMentions(text: string): string {
  rules ??= mentionRules()
  const { wordStart, beforePath, beforeQuote, quotedPath, parent } = rules
  return text
    .replace(beforePath, '$& ')
    .replace(beforeQuote, (sign, quoted: string) => quotedPath.test(quoted) || parent.test(quoted) ? `${sign} ` : sign)
    .replace(/\S+/g, word => parent.test(word) ? word.replace(wordStart, '$& ') : word)
}

/** Escapes a complete prompt. Join its parts first, because the rules read across them. */
export function plainPrompt(prompt: string): string {
  const escaped = escapeFileMentions(prompt)
  return escaped === prompt ? prompt : `${escaped}\n\nPulldemon added a space after some @ signs above.`
}

/** Keeps file mentions out of a first prompt, also one that an older relay or Action built. */
export function withPlainPrompts(driver: AgentDriver): AgentDriver {
  return { ...driver, run: ctx => driver.run({ ...ctx, userPrompt: plainPrompt(ctx.userPrompt) }) }
}
