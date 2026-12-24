import type { Document } from 'yaml'
import { convertWorkflowTemplate, NoOperationTraceWriter, parseWorkflow } from '@actions/workflow-parser'
import { parseDocument } from 'yaml'

export type Mapping = Record<string, unknown>
export type Template = Awaited<ReturnType<typeof convertWorkflowTemplate>>

export interface Workflow {
  text: string
  /** What GitHub's parser made of the file. */
  template: Template
  /** The same file as plain data, for the parts that the parser leaves alone. */
  root: Mapping
  jobs: Record<string, Mapping>
  /** The same file with positions, for edits. */
  document: Document
}

export type Reading
  = | { status: 'ok', workflow: Workflow }
    | { status: 'empty' }
    /** GitHub's published rules do not accept a line. */
    | { status: 'refused', message: string, line: number | undefined }

export function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** People paste from chats and pull requests, so drop a Markdown code fence around the file. */
function clean(input: string): string {
  const text = input.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const fence = /^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(text)
  return fence ? `${fence[1]}\n` : text
}

/** GitHub's parser can miss a `*name` that has no `&name`. The `yaml` package throws a ReferenceError for it. */
function toData(document: Document): Mapping | undefined {
  try {
    return document.toJS() as Mapping
  }
  catch (error) {
    if (error instanceof ReferenceError)
      return undefined
    throw error
  }
}

export async function readWorkflow(input: string): Promise<Reading> {
  const text = clean(input)
  if (!text.replace(/^\s*#.*$/gm, '').trim())
    return { status: 'empty' }
  const { context, value } = parseWorkflow({ name: 'workflow.yml', content: text }, new NoOperationTraceWriter())
  // Without a way to get other files, this waits for nothing and sends nothing.
  const template = value && context.errors.count === 0 ? await convertWorkflowTemplate(context, value) : undefined
  const [error] = context.errors.getErrors()
  if (error || !template)
    return { status: 'refused', message: error?.rawMessage.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, '') ?? 'This is not a workflow', line: error?.range?.start.line }
  const document = parseDocument(text)
  const root = toData(document)
  if (!root)
    return { status: 'refused', message: 'A `*name` in this file points to nothing', line: undefined }
  return { status: 'ok', workflow: { text, template, root, jobs: root.jobs as Record<string, Mapping>, document } }
}

export interface ClaudeStep {
  jobId: string
  /** The place of the step in its job. */
  index: number
  step: Mapping
  inputs: Record<string, string>
}

const ACTION = /^anthropics\/claude-code-action@/i

export function stepsOf(job: Mapping | undefined): Mapping[] {
  return Array.isArray(job?.steps) ? job.steps as Mapping[] : []
}

export function findClaudeSteps({ jobs }: Workflow): ClaudeStep[] {
  return Object.entries(jobs).flatMap(([jobId, job]) => stepsOf(job).flatMap((step, index) => {
    if (!ACTION.test(String(step.uses)))
      return []
    const inputs = isMapping(step.with) ? Object.fromEntries(Object.entries(step.with).map(([name, value]) => [name.toLowerCase(), String(value ?? '')])) : {}
    return [{ jobId, index, step, inputs }]
  }))
}

/** Other files that this one runs. Claude can be in one of them. */
export function filesCalledBy({ jobs }: Workflow): string[] {
  return Object.values(jobs).flatMap(job => [job.uses, ...stepsOf(job).map(step => step.uses)]).map(String).filter(name => name.startsWith('./') || name.includes('/.github/workflows/'))
}
