/**
 * Removes terminal codes from text that we print. File names, titles and answers come from other people,
 * and a code in them could clear the screen, rename the window or hide a line. Line breaks and tabs stay.
 */
export function plainText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
}

/** JSON for a program that can also land on a terminal. `JSON.stringify` leaves the codes above 126 as they are. */
export function plainJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007F-\u009F]/g, code => `\\u00${code.charCodeAt(0).toString(16)}`)
}
