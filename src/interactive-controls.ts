export type InteractiveAction
  = | { kind: 'fix', fingerprint: string }
    | { kind: 'file-issue', fingerprint: string }
    | { kind: 'dismiss', fingerprint: string }
    /** Dismisses a small remark, and folds remarks like it away on the next pull requests. */
    | { kind: 'remember', fingerprint: string }
    | { kind: 'implement-plan' }
    | { kind: 'release', bump: 'patch' | 'minor' }

export interface ParsedActionCheckbox {
  action: InteractiveAction
  checked: boolean
  rawLine: string
}

const CHECKBOX_LINE_PATTERN = /^\s*[-*]\s+\[([ x])\]\s+/i
const ACTION_MARKER_PATTERN = /<!--\s*pulld:action:([^\s<>]+)\s*-->/
const FINGERPRINT_ACTION_PATTERN = /^(fix|file-issue|dismiss|remember):([\w.-]{1,128})$/
const MARKER_FRAGMENT_PATTERN = /<!--|-->|🤖/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g

function cleanInlineText(value: string): string {
  return value
    .replaceAll(/[\r\n]/g, ' ')
    .replaceAll(CONTROL_CHAR_PATTERN, '')
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function sanitizeFingerprintToken(raw: string): string {
  return raw
    .trim()
    .replaceAll(MARKER_FRAGMENT_PATTERN, '')
    .replaceAll(/[^\w.-]/g, '')
    .replaceAll(/-{2,}/g, '-')
    .slice(0, 128)
}

function encodeInteractiveAction(action: InteractiveAction): string {
  switch (action.kind) {
    case 'implement-plan':
      return 'implement-plan'
    case 'release':
      return `release:${action.bump}`
    case 'fix':
    case 'file-issue':
    case 'dismiss':
    case 'remember':
      return `${action.kind}:${sanitizeFingerprintToken(action.fingerprint)}`
  }
}

function decodeInteractiveAction(encoded: string): InteractiveAction | null {
  if (!encoded || encoded.includes('--'))
    return null
  if (encoded === 'implement-plan')
    return { kind: 'implement-plan' }
  if (encoded === 'release:patch')
    return { kind: 'release', bump: 'patch' }
  if (encoded === 'release:minor')
    return { kind: 'release', bump: 'minor' }

  const match = FINGERPRINT_ACTION_PATTERN.exec(encoded)
  if (!match?.[1] || !match[2])
    return null

  const kind = match[1] as 'fix' | 'file-issue' | 'dismiss' | 'remember'
  return { kind, fingerprint: match[2] }
}

/** Formats a Markdown task-list checkbox carrying a hidden `pulld:action` marker. */
export function formatActionCheckbox(action: InteractiveAction, label: string, checked = false): string {
  const box = checked ? '[x]' : '[ ]'
  const cleanedLabel = cleanInlineText(label)
  const encoded = encodeInteractiveAction(action)
  return `- ${box} ${cleanedLabel} <!-- pulld:action:${encoded} -->`
}

/** Parses all valid `pulld:action` checkboxes from a comment body, ignoring fenced code blocks. */
export function parseActionCheckboxes(body: string): ParsedActionCheckbox[] {
  const results: ParsedActionCheckbox[] = []
  let inFence = false

  for (const rawLine of body.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue

    const checkboxMatch = CHECKBOX_LINE_PATTERN.exec(rawLine)
    if (!checkboxMatch?.[1])
      continue

    const markerMatch = ACTION_MARKER_PATTERN.exec(rawLine)
    if (!markerMatch?.[1])
      continue

    const action = decodeInteractiveAction(markerMatch[1])
    if (!action)
      continue

    results.push({
      action,
      checked: checkboxMatch[1].toLowerCase() === 'x',
      rawLine,
    })
  }

  return results
}

/** Returns only actions that transitioned from unchecked (`- [ ]`) in `beforeBody` to checked (`- [x]`) in `afterBody`. */
export function detectCheckedControls(beforeBody: string, afterBody: string): InteractiveAction[] {
  const beforeEntries = parseActionCheckboxes(beforeBody)
  const afterEntries = parseActionCheckboxes(afterBody)

  const beforeUnchecked = new Set<string>()
  const beforeChecked = new Set<string>()
  for (const entry of beforeEntries) {
    const key = encodeInteractiveAction(entry.action)
    if (entry.checked)
      beforeChecked.add(key)
    else
      beforeUnchecked.add(key)
  }

  const triggered: InteractiveAction[] = []
  const seenKeys = new Set<string>()
  for (const entry of afterEntries) {
    if (!entry.checked)
      continue
    const key = encodeInteractiveAction(entry.action)
    if (seenKeys.has(key))
      continue
    if (beforeUnchecked.has(key) && !beforeChecked.has(key)) {
      seenKeys.add(key)
      triggered.push(entry.action)
    }
  }

  return triggered
}
