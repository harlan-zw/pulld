import { isSensitiveCredentialPath } from './credential-path.ts'

interface ContextInputs {
  source: string
  head: string | undefined
  base: string | undefined
  files: readonly { path: string, previousFilename?: string | null }[] | undefined
  rules: readonly string[] | undefined
  policies: readonly string[] | undefined
  relatedWork?: readonly { kind: 'pr' | 'issue', number: number }[]
  limitations: string[]
}

function visible(path: string) {
  return /^[\w./ +()-]{1,100}$/.test(path) && !isSensitiveCredentialPath(path)
}

function paths(items: readonly string[] | undefined) {
  if (!items)
    return 'unknown'
  const shown = items.filter(visible).slice(0, 10)
  const hidden = items.length - shown.length
  return [...shown, ...(hidden ? [`(${hidden} hidden)`] : [])].join(', ') || 'none'
}

// Keep path lists bounded. Never put raw filenames into GitHub Markdown or terminal output.
export function reviewContext(input: ContextInputs): string[] {
  const revision = (sha: string | undefined) => sha && /^[a-f0-9]{40}$/i.test(sha) ? sha.slice(0, 8) : 'unknown'
  const touched = input.files?.flatMap(file => file.previousFilename ? [file.previousFilename, file.path] : [file.path])
  return [
    `${input.source} · base ${revision(input.base)} · head ${revision(input.head)}`,
    `Changed files (${input.files?.length ?? 'unknown'}) · ${paths(touched)}`,
    `Rule files · ${paths(input.rules)}`,
    `Policy files · ${paths(input.policies)}`,
    ...(input.relatedWork?.length
      ? [`Related work · ${input.relatedWork.map(item => `${item.kind === 'pr' ? 'PR' : 'Issue'} #${item.number}`).join(', ')}`]
      : []),
    ...input.limitations,
  ]
}

export function reviewContextSection(lines?: readonly string[]) {
  if (!lines?.length)
    return []
  return ['<details><summary>Review context</summary>', '', ...lines.map(line => `- \`${line}\``), '', '</details>', '']
}
