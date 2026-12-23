const MARK = '[REDACTED_PRIVATE_KEY]'
const MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g
/** A line end, or the start of a word. In a string, a line end is a backslash and a letter, and a slash can have one too. */
const PIECE = /\\{1,8}[nrt]|((?:[A-Za-z0-9+/]|\\{1,8}\/)+={0,2})/g
/** What can stand between two lines of one key. */
const BETWEEN_LINES = /^(?:\\{1,8}[nrt]|[\s+-]|Proc-Type: [\w,]{1,40}|DEK-Info: [\w,-]{1,80})*$/
const LINE_END = /[\r\n]|\\{1,8}[nr]/
const ENDS_LINE = /^[ \t]*(?:$|[\r\n"'`]|\\{1,8}[nr])/
/** The rest of the last line, and what stands before the end marker in its own line. */
const ENDS_KEY = /^(?:\\{1,8}[nrt]|<br ?\/?>|[^A-Za-z0-9/\n\\<])*(?:\n[^\n]{0,80})?$/
/** Longer than any key, also with a file name in front of each line. */
const MAX_KEY_CHARS = 64_000
const MAX_GAP_CHARS = 80
/** An encrypted key can start with two headers. */
const MAX_HEADER_CHARS = 300

/** The first letters of a key, because its first bytes give its type and length. */
const KEY_START = /^(?:M[A-P]|b3Bl).{12}/

/** Ordinary words, names and commit ids do not look like this. After one line of a key, less proof is enough. */
function looksRandom(word: string, previous: number | undefined): boolean {
  if (previous !== undefined && word.length >= 16 && word.length === previous)
    return true
  return word.length >= 20 && /[a-z]/.test(word) && /[A-Z]/.test(word) && (word.length >= (previous === undefined ? 56 : 32) || /\d/.test(word))
}

/** Finds the lines of a key that starts at the beginning of `body`. */
function findKeyLines(body: string, hasEnd: boolean): [start: number, end: number][] {
  const lines: [number, number][] = []
  let last = 0
  /** Length of the last line that looks random. */
  let previous: number | undefined
  for (const piece of body.matchAll(PIECE)) {
    const word = piece[1]
    if (word === undefined)
      continue
    const start = piece.index
    const end = start + word.length
    const gap = body.slice(last, start)
    if (gap.length > (last === 0 && /DEK-Info|Proc-Type/.test(gap) ? MAX_HEADER_CHARS : MAX_GAP_CHARS))
      break
    const isNextLine = BETWEEN_LINES.test(gap)
    const rest = body.slice(end, end + 200)
    const random = looksRandom(word, previous) || (last === 0 && KEY_START.test(word))
    const fillsLine = isNextLine && (start === 0 || LINE_END.test(gap)) && ENDS_LINE.test(rest)
    const closesKey = previous !== undefined && hasEnd && end + 200 > body.length && ENDS_KEY.test(rest)
    if (random || fillsLine || closesKey) {
      lines.push([start, end])
      last = end
      if (random)
        previous = word.length
    }
  }
  return lines
}

/**
 * Hides private keys, and only them. Text between two markers stays when it is no key, so that nobody can hide
 * code or a finding by quoting markers. It hides a key without an end too, up to where the key stops.
 */
export function hidePrivateKeys(text: string): string {
  const markers = [...text.matchAll(MARKER)]
  let output = ''
  let written = 0
  const hide = (start: number, end: number): void => {
    const between = text.slice(written, start)
    // One mark is enough for lines that follow each other.
    output += output.endsWith(MARK) && between.length < MAX_HEADER_CHARS && BETWEEN_LINES.test(between) ? '' : `${between}${MARK}`
    written = end
  }
  for (const [index, marker] of markers.entries()) {
    if (marker[1] !== 'BEGIN')
      continue
    const next = markers[index + 1]
    const start = marker.index + marker[0].length
    const limit = next?.index ?? text.length
    const hasEnd = next?.[1] === 'END' && limit - start <= MAX_KEY_CHARS
    const lines = findKeyLines(text.slice(start, Math.min(limit, start + MAX_KEY_CHARS)), hasEnd)
    if (lines.length === 0)
      continue
    hide(marker.index, start)
    for (const [from, to] of lines)
      hide(start + from, start + to)
    if (hasEnd && limit - (start + lines.at(-1)![1]) <= MAX_GAP_CHARS)
      hide(limit, limit + next[0].length)
  }
  return output + text.slice(written)
}
