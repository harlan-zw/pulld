import type { DaemonDriverStatus, SafeOutputType } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validateGuardPath } from '../sandbox.ts'
import { redactSecrets } from '../scrubber.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { isContentPolicyRefusal } from './errors.ts'
import { extractDriverTurnProposals, formatVerifyFeedbackPrompt } from './proposals.ts'

export interface HttpDriverOptions {
  baseUrl?: string
  apiKey?: string
  model?: string
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_SESSIONS = 64
const PROBE_TIMEOUT_MS = 5_000
const MAX_HTTP_WORKSPACE_CONTEXT_CHARS = 120_000
const MAX_HTTP_CONTEXT_JSON_CHARS = 16_000
const MAX_HTTP_PATCH_CHARS = 64_000
const MAX_HTTP_CHANGED_FILE_CHARS = 12_000
const MAX_HTTP_CHANGED_FILES = 16

async function readSafeWorkspaceTextFile(
  workspaceDir: string,
  relPath: string,
  maxChars?: number,
): Promise<string | null> {
  if (!validateGuardPath(workspaceDir, relPath))
    return null
  const fullPath = join(workspaceDir, relPath)
  const info = await lstat(fullPath).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isFile())
    return null
  const buf = await readFile(fullPath).catch(() => null)
  if (!buf || buf.includes(0))
    return null
  const text = buf.toString('utf8')
  if (text.trim().length === 0)
    return null
  if (maxChars === undefined || text.length <= maxChars)
    return text
  return `${text.slice(0, maxChars)}\n...[truncated]`
}

function extractChangedPathsFromPatch(patch: string): string[] {
  const paths: string[] = []
  for (const line of patch.split(/\r?\n/)) {
    if (!line.startsWith('+++ b/'))
      continue
    const relPath = line.slice('+++ b/'.length).trim()
    if (relPath && relPath !== '/dev/null' && !paths.includes(relPath))
      paths.push(relPath)
  }
  return paths
}

function extractChangedPathsFromContextJson(rawJson: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson) as unknown
  }
  catch {
    return []
  }
  if (!isPlainObject(parsed))
    return []
  const candidates = Array.isArray(parsed.changedFiles)
    ? parsed.changedFiles
    : Array.isArray(parsed.files)
      ? parsed.files
      : []
  const paths: string[] = []
  for (const item of candidates) {
    const relPath = typeof item === 'string'
      ? item.trim()
      : isPlainObject(item) && typeof item.path === 'string'
        ? item.path.trim()
        : isPlainObject(item) && typeof item.filename === 'string'
          ? item.filename.trim()
          : ''
    if (relPath && !paths.includes(relPath))
      paths.push(relPath)
  }
  return paths
}

async function buildHttpWorkspaceContext(
  workspaceDir: string,
  allowedOutputs: readonly SafeOutputType[],
  options: {
    incremental?: boolean
    hasSnapshot?: boolean
    snapshotHeadVerified?: boolean
    metadataPrDiff?: string
    metadataPrDiffTruncated?: boolean
  } = {},
): Promise<Result<string, TaskFailure>> {
  const sections: string[] = []
  let usedChars = 0

  const appendSection = (heading: string, content: string): void => {
    const remaining = MAX_HTTP_WORKSPACE_CONTEXT_CHARS - usedChars
    if (remaining <= heading.length + 16)
      return
    const bodyBudget = remaining - heading.length - 8
    const clipped = content.length <= bodyBudget
      ? content
      : `${content.slice(0, Math.max(0, bodyBudget - 15))}\n...[truncated]`
    const block = `### ${heading}\n${clipped}`
    sections.push(block)
    usedChars += block.length + 2
  }

  const isReview = allowedOutputs.includes('post_review')
  const isIncremental = options.incremental === true
  if (isReview && options.metadataPrDiffTruncated === true) {
    return err({
      _tag: 'Permanent',
      message: 'PR diff exceeds the HTTP agent provider limit. Use a CLI agent provider for full review coverage.',
    })
  }
  const contextJson = await readSafeWorkspaceTextFile(workspaceDir, '.pulld-context.json', MAX_HTTP_CONTEXT_JSON_CHARS)

  // Prefer .pulld-incremental.patch ONLY when trusted job metadata marks an incremental review,
  // preventing a PR-committed fake .pulld-incremental.patch from hiding the full .pulld-diff.patch.
  const rawIncrementalPatch = isIncremental
    ? await readSafeWorkspaceTextFile(workspaceDir, '.pulld-incremental.patch')
    : null
  const rawFullPatch = rawIncrementalPatch === null
    ? await readSafeWorkspaceTextFile(workspaceDir, '.pulld-diff.patch')
    : null
  const metadataPatch = (
    rawIncrementalPatch === null
    && rawFullPatch === null
    && options.hasSnapshot !== true
    && typeof options.metadataPrDiff === 'string'
    && options.metadataPrDiff.trim().length > 0
  )
    ? options.metadataPrDiff
    : null
  const activePatch = rawIncrementalPatch ?? rawFullPatch ?? metadataPatch
  const activePatchName = rawIncrementalPatch !== null ? '.pulld-incremental.patch' : '.pulld-diff.patch'

  if (activePatch !== null) {
    if (isReview && activePatch.length > MAX_HTTP_PATCH_CHARS) {
      return err({
        _tag: 'Permanent',
        message: 'PR diff exceeds the HTTP agent provider limit. Use a CLI agent provider for full review coverage.',
      })
    }
    const boundedPatch = activePatch.length <= MAX_HTTP_PATCH_CHARS
      ? activePatch
      : `${activePatch.slice(0, MAX_HTTP_PATCH_CHARS)}\n...[truncated]`
    appendSection(activePatchName, boundedPatch)
  }

  if (contextJson !== null)
    appendSection('.pulld-context.json', contextJson)

  if (isReview && activePatch === null) {
    return err({
      _tag: 'Permanent',
      message: isIncremental
        ? 'HTTP review requires a complete .pulld-incremental.patch or .pulld-diff.patch file in the workspace.'
        : 'HTTP review requires a complete .pulld-diff.patch file in the workspace.',
    })
  }

  // Only include changed-file excerpts from workspaceDir when the snapshot checkout was
  // verified at headSha; otherwise send only the verified diff + context to avoid stale files.
  if (options.snapshotHeadVerified === true) {
    const changedPaths = new Set<string>()
    if (activePatch !== null) {
      for (const relPath of extractChangedPathsFromPatch(activePatch))
        changedPaths.add(relPath)
    }
    if (contextJson !== null) {
      for (const relPath of extractChangedPathsFromContextJson(contextJson))
        changedPaths.add(relPath)
    }

    let includedFiles = 0
    for (const relPath of changedPaths) {
      if (includedFiles >= MAX_HTTP_CHANGED_FILES || usedChars >= MAX_HTTP_WORKSPACE_CONTEXT_CHARS - 256)
        break
      if (relPath.startsWith('.pulld-') || relPath === '.git' || relPath.startsWith('.git/'))
        continue
      const fileContent = await readSafeWorkspaceTextFile(workspaceDir, relPath, MAX_HTTP_CHANGED_FILE_CHARS)
      if (fileContent === null)
        continue
      appendSection(`Workspace File: ${relPath}`, fileContent)
      includedFiles += 1
    }
  }

  if (sections.length === 0)
    return ok('')

  return ok(`<workspace_context untrusted="true">\n${sections.join('\n\n')}\n</workspace_context>`)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const redacted = redactSecrets(text).replace(/[\r\n]+/g, ' ').trim()
  if (redacted.length <= MAX_LOG_SUMMARY_CHARS)
    return redacted
  return `${redacted.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function normalizeHttpBaseUrl(raw: string | undefined): Result<string, TaskFailure> {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed)
    return err({ _tag: 'Configuration', message: 'Set PULLD_HTTP_BASE_URL or OLLAMA_HOST to enable the HTTP agent provider.' })
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid HTTP agent provider URL "${trimmed}". Use a valid http:// or https:// address.` })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return err({ _tag: 'Configuration', message: `Unsupported URL protocol "${parsed.protocol}". Use http:// or https://.` })
  return ok(parsed.toString().replace(/\/+$/, ''))
}

function resolveCompletionsUrl(baseUrl: string): string {
  if (/\/chat\/completions$/i.test(baseUrl))
    return baseUrl
  if (/\/v1$/i.test(baseUrl))
    return `${baseUrl}/chat/completions`
  return `${baseUrl}/v1/chat/completions`
}

function resolveModelsProbeUrl(baseUrl: string): string {
  if (/\/chat\/completions$/i.test(baseUrl))
    return baseUrl.replace(/\/chat\/completions$/i, '/models')
  if (/\/v1$/i.test(baseUrl))
    return `${baseUrl}/models`
  return `${baseUrl}/v1/models`
}

function formatEndpointLabel(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`
  }
  catch {
    return 'configured endpoint'
  }
}

function parseHttpUsage(payload: Record<string, unknown>): Usage | undefined {
  const raw = isPlainObject(payload.usage) ? payload.usage : null
  if (!raw)
    return undefined
  const input = isNonNegativeInt(raw.prompt_tokens)
    ? raw.prompt_tokens
    : isNonNegativeInt(raw.input_tokens)
      ? raw.input_tokens
      : null
  const output = isNonNegativeInt(raw.completion_tokens)
    ? raw.completion_tokens
    : isNonNegativeInt(raw.output_tokens)
      ? raw.output_tokens
      : null
  if (input === null || output === null)
    return undefined
  const promptDetails = isPlainObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : null
  const cached = promptDetails && isNonNegativeInt(promptDetails.cached_tokens)
    ? promptDetails.cached_tokens
    : isNonNegativeInt(raw.cached_tokens)
      ? raw.cached_tokens
      : 0
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: null,
  }
}

function extractMessageContent(message: Record<string, unknown>): string {
  if (typeof message.content === 'string')
    return message.content
  if (Array.isArray(message.content)) {
    const parts: string[] = []
    for (const part of message.content) {
      if (typeof part === 'string')
        parts.push(part)
      else if (isPlainObject(part) && typeof part.text === 'string')
        parts.push(part.text)
    }
    return parts.join('')
  }
  return ''
}

function extractErrorMessage(bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed)
    return ''
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.error) && typeof parsed.error.message === 'string')
        return parsed.error.message.trim()
      if (typeof parsed.error === 'string')
        return parsed.error.trim()
      if (typeof parsed.message === 'string')
        return parsed.message.trim()
    }
  }
  catch {
    // Non-JSON error body; fall back to raw text.
  }
  return trimmed.slice(0, 500)
}

function classifyHttpErrorStatus(status: number, diagnostic: string): Result<never, TaskFailure> {
  const clean = redactSecrets(diagnostic).trim()
  if (isContentPolicyRefusal(clean))
    return err({ _tag: 'ContentPolicy', message: 'HTTP agent provider refused the request under its content policy.' })
  if (status === 401 || status === 403)
    return err({ _tag: 'Authorization', message: `HTTP agent provider rejected credentials (HTTP ${status}). Check PULLD_HTTP_API_KEY.` })
  if (status === 429)
    return err({ _tag: 'Capacity', message: 'HTTP agent provider hit a rate limit (HTTP 429). Retry later.' })
  if (status >= 500 || status === 408)
    return err({ _tag: 'Transient', message: `HTTP agent provider returned HTTP ${status}${clean ? `: ${clean}` : '.'}` })
  if (status === 400 || status === 404 || status === 422)
    return err({ _tag: 'Configuration', message: `HTTP agent provider rejected the request (HTTP ${status})${clean ? `: ${clean}` : '.'}` })
  return err({ _tag: 'Permanent', message: clean || `HTTP agent provider failed with HTTP ${status}.` })
}

/**
 * OpenAI-compatible / Ollama HTTP agent driver.
 *
 * Speaks standard `/v1/chat/completions` against an operator-configured local open-weight
 * server (such as Ollama) or paid API endpoint. Never reads host CLI OAuth tokens or
 * proxies consumer subscriptions (see COMPLIANCE.md).
 */
export function createHttpDriver(options: HttpDriverOptions = {}): AgentDriver {
  const baseEnv = options.env ?? process.env
  const fetchImpl = options.fetch ?? globalThis.fetch
  const sessions = new Map<string, ChatMessage[]>()

  const rememberSession = (sessionId: string, messages: ChatMessage[]): void => {
    if (sessions.size >= MAX_SESSIONS && !sessions.has(sessionId)) {
      const oldestKey = sessions.keys().next().value
      if (oldestKey !== undefined)
        sessions.delete(oldestKey)
    }
    sessions.set(sessionId, messages)
  }

  const resolveBaseUrl = (): Result<string, TaskFailure> =>
    normalizeHttpBaseUrl(options.baseUrl ?? baseEnv.PULLD_HTTP_BASE_URL ?? baseEnv.OLLAMA_HOST)

  const resolveApiKey = (): string | undefined => {
    const raw = (options.apiKey ?? baseEnv.PULLD_HTTP_API_KEY ?? baseEnv.PULLD_API_KEY)?.trim()
    return raw && raw.length > 0 ? raw : undefined
  }

  const resolveModel = (ctx: DriverRunContext): string | undefined => {
    const raw = (ctx.model ?? ctx.job.model ?? options.model ?? baseEnv.PULLD_HTTP_MODEL ?? baseEnv.OLLAMA_MODEL)?.trim()
    return raw && raw.length > 0 ? raw : undefined
  }

  const executeTurn = async (
    ctx: DriverRunContext,
    messages: ChatMessage[],
    sessionId: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'HTTP turn was cancelled before starting.' })

    const baseUrlRes = resolveBaseUrl()
    if (baseUrlRes._tag === 'Err')
      return baseUrlRes

    const model = resolveModel(ctx)
    if (!model) {
      return err({
        _tag: 'Configuration',
        message: 'HTTP agent provider needs a model name. Set PULLD_HTTP_MODEL or OLLAMA_MODEL.',
      })
    }

    const endpointUrl = resolveCompletionsUrl(baseUrlRes.value)
    const apiKey = resolveApiKey()
    const timeoutMs = Math.max(1, ctx.job.limits.timeoutSec) * 1000
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combinedSignal = AbortSignal.any([ctx.signal, timeoutSignal])

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'accept': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    }

    const responseRes = await Promise.resolve()
      .then(() => fetchImpl(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages }),
        signal: combinedSignal,
      }))
      .then(ok, (error: unknown) => {
        if (ctx.signal.aborted)
          return err<TaskFailure>({ _tag: 'Permanent', message: 'HTTP turn was cancelled.' })
        if (timeoutSignal.aborted)
          return err<TaskFailure>({ _tag: 'Transient', message: 'HTTP turn timed out.' })
        const message = error instanceof Error ? error.message : String(error)
        return err<TaskFailure>({ _tag: 'Transient', message: `HTTP provider request failed: ${redactSecrets(message)}` })
      })
    if (responseRes._tag === 'Err')
      return responseRes

    const response = responseRes.value
    const bodyText = await response.text().catch(() => '')
    if (!response.ok)
      return classifyHttpErrorStatus(response.status, extractErrorMessage(bodyText))

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText) as unknown
    }
    catch {
      return err({ _tag: 'Transient', message: 'HTTP provider returned invalid JSON.' })
    }

    if (!isPlainObject(parsed))
      return err({ _tag: 'Transient', message: 'HTTP provider returned a non-object JSON payload.' })

    const usage = parseHttpUsage(parsed)
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    const firstChoice = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : null
    if (!firstChoice)
      return err({ _tag: 'Transient', message: 'HTTP provider response contained no completion choices.', ...(usage ? { usage } : {}) })

    const finishReason = typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason.trim().toLowerCase() : ''
    if (finishReason === 'content_filter')
      return err({ _tag: 'ContentPolicy', message: 'HTTP provider refused the request under its content policy.', ...(usage ? { usage } : {}) })

    const messageObj = isPlainObject(firstChoice.message) ? firstChoice.message : null
    const finalText = (messageObj ? extractMessageContent(messageObj) : '').trim()

    if (finalText.length > 0) {
      ctx.onEvent({
        type: 'agent.log',
        stream: 'text',
        summary: truncateSummary(finalText),
      })
    }

    rememberSession(sessionId, [...messages, { role: 'assistant', content: finalText }])

    const proposals = await extractDriverTurnProposals(ctx, finalText)

    return ok({
      sessionId,
      proposals,
      finalText,
      ...(usage !== undefined ? { usage } : {}),
    })
  }

  return {
    id: 'http',
    async probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return { kind: 'http', id: 'http', ready: false, detail: 'Probe cancelled.' }

      const baseUrlRes = resolveBaseUrl()
      if (baseUrlRes._tag === 'Err')
        return { kind: 'http', id: 'http', ready: false, detail: baseUrlRes.error.message }

      const probeUrl = resolveModelsProbeUrl(baseUrlRes.value)
      const apiKey = resolveApiKey()
      const timeoutSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      }

      const checkEndpoint = async (url: string): Promise<Result<Response, string>> =>
        Promise.resolve()
          .then(() => fetchImpl(url, { method: 'GET', headers, signal: combinedSignal }))
          .then(ok, (error: unknown) => {
            if (signal?.aborted)
              return err('Probe cancelled.')
            if (timeoutSignal.aborted)
              return err('HTTP agent provider probe timed out. Check that the server is running.')
            const message = error instanceof Error ? error.message : String(error)
            return err(`Cannot reach HTTP agent provider: ${redactSecrets(message)}`)
          })

      let res = await checkEndpoint(probeUrl)
      if (res._tag === 'Ok' && res.value.status === 404 && !/\/v1(?:\/chat\/completions)?$/i.test(baseUrlRes.value)) {
        // Ollama older servers expose /api/tags even when /v1/models is absent.
        res = await checkEndpoint(`${baseUrlRes.value}/api/tags`)
      }

      if (res._tag === 'Err')
        return { kind: 'http', id: 'http', ready: false, detail: res.error.slice(0, 256) }

      if (res.value.ok) {
        return {
          kind: 'http',
          id: 'http',
          ready: true,
          detail: `Reachable (${formatEndpointLabel(baseUrlRes.value)}).`,
        }
      }
      if (res.value.status === 401 || res.value.status === 403)
        return { kind: 'http', id: 'http', ready: false, detail: `HTTP agent provider rejected credentials (HTTP ${res.value.status}). Check PULLD_HTTP_API_KEY.` }
      return { kind: 'http', id: 'http', ready: false, detail: `HTTP agent provider probe returned HTTP ${res.value.status}.` }
    },
    async run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      const workspaceContextRes = await buildHttpWorkspaceContext(
        ctx.sandbox.workspaceDir,
        ctx.job.allowedOutputs,
        {
          incremental: ctx.job.metadata?.incremental === true,
          hasSnapshot: Boolean(ctx.job.snapshotUrl?.trim()),
          snapshotHeadVerified: ctx.job.metadata?.snapshotHeadVerified === true,
          ...(typeof ctx.job.metadata?.prDiff === 'string' ? { metadataPrDiff: ctx.job.metadata.prDiff } : {}),
          ...(ctx.job.metadata?.prDiffTruncated === true ? { metadataPrDiffTruncated: true } : {}),
        },
      )
      if (workspaceContextRes._tag === 'Err')
        return workspaceContextRes

      const hydratedUserPrompt = workspaceContextRes.value.length > 0
        ? `${ctx.userPrompt}\n\n${workspaceContextRes.value}`
        : ctx.userPrompt

      const messages: ChatMessage[] = []
      if (ctx.systemPrompt.trim().length > 0)
        messages.push({ role: 'system', content: ctx.systemPrompt })
      messages.push({ role: 'user', content: hydratedUserPrompt })
      const sessionId = `http-${randomUUID()}`
      return executeTurn(ctx, messages, sessionId)
    },
    resume(
      ctx: DriverRunContext,
      sessionId: string,
      feedback: VerifyFeedback,
    ): Promise<Result<DriverTurnResult, TaskFailure>> {
      const prior = sessions.get(sessionId)
      const messages: ChatMessage[] = prior
        ? [...prior, { role: 'user', content: formatVerifyFeedbackPrompt(feedback) }]
        : [
            ...(ctx.systemPrompt.trim().length > 0 ? [{ role: 'system' as const, content: ctx.systemPrompt }] : []),
            { role: 'user', content: ctx.userPrompt },
            { role: 'user', content: formatVerifyFeedbackPrompt(feedback) },
          ]
      return executeTurn(ctx, messages, sessionId)
    },
  }
}
