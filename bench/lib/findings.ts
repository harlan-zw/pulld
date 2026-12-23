import { WORK_REPO } from './sandbox.ts'

export interface Finding {
  path?: string
  line?: number
  /** What a person reads, in one piece. */
  text: string
  /** The arm calls it minor or not caused by the change. */
  minor: boolean
}

interface PatchRow { row: number, line: number, added: boolean }

/** Maps each kept or added row of a patch to its line in the file after the change. */
export function indexPatch(patch: string): Map<string, PatchRow[]> {
  const files = new Map<string, PatchRow[]>()
  let rows: PatchRow[] | undefined
  let line = 0
  let oldLeft = 0
  let newLeft = 0
  patch.split('\n').forEach((text, index) => {
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith('\\'))
        return
      if (text.startsWith('-')) {
        oldLeft--
        return
      }
      rows?.push({ row: index + 1, line: line++, added: text.startsWith('+') })
      newLeft--
      if (!text.startsWith('+'))
        oldLeft--
      return
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1)
      line = Number(hunk[2])
      newLeft = Number(hunk[3] ?? 1)
    }
    else if (text.startsWith('+++ ')) {
      rows = []
      files.set(text.slice(4).replace(/\t$/, '').replace(/^b\//, ''), rows)
    }
  })
  return files
}

/** Says if the cited line is new, stands beside a new line in the diff, is a patch row that the arm copied, or is none of these. */
export function checkLine(finding: Pick<Finding, 'path' | 'line'>, patch: Map<string, PatchRow[]>): 'changed' | 'beside a change' | 'patch row' | 'elsewhere' | 'none' {
  if (!finding.path || !finding.line)
    return 'none'
  const rows = patch.get(finding.path) ?? []
  const cited = rows.find(row => row.line === finding.line)
  if (cited)
    return cited.added ? 'changed' : 'beside a change'
  return rows.some(row => row.row === finding.line) ? 'patch row' : 'elsewhere'
}

function plain(text: string): string {
  return text.replace(/\*\*/g, '').replace(/\s*\n\s*(?:[-*] )?/g, ' ').trim()
}

const LIST_MARK = /^(?:\d+\.|[-*]|#{2,4} \d+\.)\s+/
const PLACE = /`([^`\s]+\.\w+)(?::[~L]*(\d+)(?:[^`\d][^`]*)?)?`(?:[ ,(]*(?:lines? |L)(\d+))?/

/** Splits a written review into findings. A finding is a top-level item that opens with a file name. */
export function parseWrittenReview(text: string): Finding[] {
  const items: string[] = []
  let open = false
  let skip = false
  for (const line of text.replaceAll(`${WORK_REPO}/`, '').split('\n')) {
    if (/^#{1,4} |^\*\*[^`]+\*\*:?$/.test(line)) {
      open = false
      // A list of what the review checked and found to be right is not a list of findings.
      skip = /✅|^\W*(?:checked(?:,? and (?:fine|good|correct|ok))?|looks? (?:fine|good|right)|no (?:issues?|problems?)(?: found)?)\W*$/i.test(line)
    }
    // Under a bold opening line, a plain bullet is a detail of that finding.
    const isDetail: boolean = open && items.at(-1)!.startsWith('**') && !/^(?:[-*] |\d+\. )?\*\*/.test(line)
    const isItem: boolean = !skip && !isDetail && (LIST_MARK.test(line) || line.startsWith('**')) && PLACE.test(line.slice(0, 200))
    if (isItem)
      items.push(line)
    else if (open)
      items[items.length - 1] += `\n${line}`
    open ||= isItem
  }
  return items.map((item) => {
    const place = PLACE.exec(item)!
    const line = place[2] ?? place[3]
    const body = plain(item.replace(LIST_MARK, ''))
    return { path: place[1]!, ...(line ? { line: Number(line) } : {}), text: body, minor: /^(?:nit|pre-existing)\b/i.test(body) }
  })
}

interface StructuredFinding { summary: string, proof?: string, fix?: string, severity: string, confidence: number, path?: string, line?: number }

/** Keeps only what Pulldemon shows a person. It hides low severity and confidence under 60. */
export function shownFindings(findings: readonly StructuredFinding[]): Finding[] {
  return findings
    .filter(finding => finding.severity !== 'low' && finding.confidence >= 60)
    .map(finding => ({
      ...(finding.path ? { path: finding.path } : {}),
      ...(finding.line ? { line: finding.line } : {}),
      text: plain([finding.summary.replace(/[.\s]*$/, '.'), finding.proof, finding.fix && `Fix: ${finding.fix}`].filter(Boolean).join(' ')),
      minor: false,
    }))
}
