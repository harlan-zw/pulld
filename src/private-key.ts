const MARK = '[REDACTED_PRIVATE_KEY]'
const MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g

// A string holds a line end as backslashes and a letter. JSON in JSON doubles the backslashes each time.
const BACKSLASHES = String.raw`\\{1,64}`
// Start only at the first backslash, so a long row of them is read once.
const ESCAPE = String.raw`(?<!\\)${BACKSLASHES}`
const INVISIBLE = String.raw`\u00AD\u200B-\u200F\u2060\uFEFF`
/** One letter of a key that a program wrote in another way. */
const REWRITTEN = String.raw`${ESCAPE}(?:\/|u00(?:2b|2f|3d))|&(?:#(?:43|47|61|x2b|x2f|x3d)|plus|sol|equals);|%(?:2b|2f|3d)|=3d`
const WORD_OR_LINE_END = new RegExp(String.raw`${ESCAPE}[nrt]|((?:[a-z0-9+/${INVISIBLE}]|${REWRITTEN})+={0,2})`, 'gi')
const REWRITTEN_LETTER = new RegExp(REWRITTEN, 'gi')
const INVISIBLE_LETTER = new RegExp(`[${INVISIBLE}]`, 'g')

const LINE_END = new RegExp(String.raw`[\r\n]|${ESCAPE}[nr]`)
/** What stands between two lines of one key, when each line holds only the key. */
const BETWEEN_LINES = new RegExp(String.raw`^(?:${BACKSLASHES}[nrt]|[\s+-]|Proc-Type: 4,ENCRYPTED|DEK-Info: [A-Z0-9-]{1,40},[0-9A-F]{0,64})*$`)
const ENDS_LINE = new RegExp(String.raw`^[ \t]*(?:$|[\r\n"'\x60]|${BACKSLASHES}[nr])`)
/** The rest of the last line, and what stands before the end marker in its own line. */
const ENDS_KEY = new RegExp(String.raw`^(?:${BACKSLASHES}[nrt]|<br ?\/?>|[^a-z0-9/\n\\<])*(?:\n[^\n]*)?$`, 'i')
/** An encrypted key of the old kind can start with any letters, but it has headers. */
const AFTER_HEADERS = /DEK-Info: [\w,-]{1,100}[^\w,-]/
const HEADER = /(?:Proc-Type|DEK-Info): /
/** A name in code goes on with one of these. A line of a key does not. */
const GOES_ON = /^[\w.({:;@$]/

/** Longer than any key, also with a long file name in front of each line. */
const MAX_KEY_CHARS = 64_000
/** Without an end marker, the next line of a key must come soon. A log can put a lot of text before each line. */
const MAX_GAP_CHARS = 400
/** The two headers and the empty line after them can each have that much text too. */
const MAX_HEADER_CHARS = 4 * MAX_GAP_CHARS + 200
const NEAR_CHARS = 80
/** A line number before a line of a key can grow by this much. */
const MAX_INDENT_CHANGE = 8

/** The first bytes of a key give its type and length, so its first letters are always these. A diff puts a plus before them, and a colour a code such as `32m`. */
const KEY_START = /^(?:\d{0,3}m)?\+?(?:MI[GI]|(?=.*[a-z])(?:M[A-P]|b3Bl)).{12}/

const isMixed = (word: string) => /[a-z]/.test(word) && /[A-Z]/.test(word)

/** Ordinary words, names and commit ids do not look like this. A key can also be written as hex. */
function looksRandom(word: string): boolean {
  return (isMixed(word) && (word.length >= 56 || (word.length >= 40 && /\d/.test(word)))) || /^[\da-f]{48,}$/i.test(word)
}

/** Finds the lines of a key that starts at the beginning of `body`. */
function findKeyLines(body: string, hasEnd: boolean): [start: number, end: number][] {
  const lines: [number, number][] = []
  let last = 0
  /** The length of a full line of this key. */
  let width: number | undefined
  /** The length of the text before that line. A log puts about the same text before each line. */
  let indent = 0
  let hasShortLine = false
  for (const piece of body.matchAll(WORD_OR_LINE_END)) {
    if (piece[1] === undefined)
      continue
    const start = piece.index
    const end = start + piece[1].length
    const gap = body.slice(last, Math.min(start, last + MAX_HEADER_CHARS))
    if (!hasEnd && start - last > (HEADER.test(gap) ? MAX_HEADER_CHARS : MAX_GAP_CHARS))
      break
    const rest = body.slice(end, end + 200)
    const word = piece[1].replace(INVISIBLE_LETTER, '').replace(REWRITTEN_LETTER, '+')
    // A name can look random too. But the start of a key, or a line as long as the one before it, is no name, whatever follows it.
    const isKeyLine = width === undefined
      ? KEY_START.test(word) || (word.length >= 16 && AFTER_HEADERS.test(gap))
      : word.length >= 16 && word.length === width
    // Names of 56 letters and more go on with a dot, as in a path. A key line can end with `$` or `;`.
    const isFullLine = isKeyLine || (looksRandom(word) && (!GOES_ON.test(rest) || (word.length >= 56 && /^[$;:@]/.test(rest))))
    // The last line of a key is shorter. When it stands alone, only one line can be it, so a list of words after a key stays.
    const standsAlone = !hasShortLine && gap.length < MAX_GAP_CHARS && LINE_END.test(gap) && BETWEEN_LINES.test(gap) && ENDS_LINE.test(rest)
    const isLastLine = !isFullLine && width !== undefined && (
      standsAlone
      || (hasEnd && body.length - end < MAX_GAP_CHARS && ENDS_KEY.test(body.slice(end)))
      || (!GOES_ON.test(rest) && isMixed(word) && word.length >= 20 && (word.length >= 32 || /\d/.test(word)) && (hasEnd || gap.length <= Math.max(NEAR_CHARS, indent + MAX_INDENT_CHANGE)))
    )
    if (isFullLine || isLastLine) {
      lines.push([start, end])
      last = end
      if (isFullLine) {
        width = word.length
        indent = gap.length
      }
      else {
        hasShortLine = true
      }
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
    output += written > 0 && between.length < MAX_GAP_CHARS && BETWEEN_LINES.test(between) ? '' : `${between}${MARK}`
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
    if (hasEnd)
      hide(limit, limit + next[0].length)
  }
  return output + text.slice(written)
}
