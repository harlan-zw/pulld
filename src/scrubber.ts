import type { SafeOutputProposal } from './protocol.ts'
import { MAX_CLASSIFICATION_INVARIANT_CHARS, MAX_CLASSIFICATION_TEXT_CHARS } from './protocol.ts'

export { extractClosingIssueRefs, neutralizeGitHubMarkdown, neutralizeGitHubTitle } from './markdown-neutralize.ts'
export type { MarkdownNeutralizeMode, NeutralizeGitHubMarkdownOptions } from './markdown-neutralize.ts'

export interface ScrubberOptions {
  /** Extra host-specific paths, usernames, or internal hostnames to redact. */
  privateDetails?: readonly string[]
  /**
   * When true (default), strips non-newline ASCII control characters before secret/private-detail
   * matching so downstream Markdown neutralization cannot reconstruct split secrets. Set false
   * for raw code diffs (`propose_patch.diff`) whose bytes must stay identical to verified patches.
   */
  stripControlChars?: boolean
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/(x-access-token:)[^@\s]+(@)/gi, '$1***$2'],
  [/\b(gh[pousr]_)[A-Za-z0-9]{16,}\b/g, '$1***'],
  [/\b(github_pat_)\w{16,}\b/g, '$1***'],
  [/\b(sk-ant-[\w-]{8,})\b/g, 'sk-ant-***'],
  [/\b(sk-proj-[\w-]{8,})\b/g, 'sk-proj-***'],
  [/\b(sk-)[\w-]{16,}\b/g, '$1***'],
  [/\b(Bearer\s+)[\w.-]{16,}\b/gi, '$1***'],
  [/\b(eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})\b/g, '[REDACTED_JWT]'],
  [/\b(sntrys_)[\w.-]{20,}/g, '$1***'],
  [/\b(sntryu_)[\w.-]{20,}/g, '$1***'],
  [/\bpulld_sk_v1\.[\w-]{20,}\b/g, 'pulld_sk_v1.***'],
  [/(https:\/\/)[a-f0-9]{16,}(?::[a-f0-9]{16,})?(@[^\s/]*sentry\.io\/\d+)/gi, '$1***$2'],
  [/("?(?:access_token|refresh_token|oauth_token|api_key|private_key|client_secret)"?\s*[:=]\s*"?)([^"\s,}]{12,})("?)/gi, '$1***$3'],
  [/("?\b\w*_(?:AUTH|API)_TOKEN"?\s*[:=]\s*["']?)([^\s"'`,;}]{8,})(["']?)/gi, '$1***$3'],
]

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_CHARS = /[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g

/**
 * Redacts credentials, tokens, PEM keys, JWTs, and optional host-private paths/hostnames
 * before any text leaves the daemon or reaches GitHub.
 */
export function redactSecrets(input: string, options: ScrubberOptions = {}): string {
  // Strip ASCII control characters before secret/private-detail matching so control-char
  // normalization downstream cannot reconstruct redacted secrets or private paths.
  let out = options.stripControlChars === false
    ? input
    : input.replace(NON_NEWLINE_CONTROL_CHARS, '')
  for (const [pattern, replacement] of SECRET_PATTERNS)
    out = out.replace(pattern, replacement)

  if (options.privateDetails && options.privateDetails.length > 0) {
    for (const detail of options.privateDetails) {
      const trimmed = detail.trim()
      if (trimmed.length < 4)
        continue
      out = out.replace(new RegExp(escapeRegex(trimmed), 'gi'), '[REDACTED_PRIVATE]')
    }
  }
  return out
}

/** A shorter name can be an ordinary word, such as `ana` or `admin`. */
const MIN_PROXY_TOKEN_CHARS = 12

/**
 * The login of each proxy in the environment, for `privateDetails`: `user:password`, or a token in the place of the name.
 * A general rule for such URLs would also change ordinary code, such as a database address in a test.
 */
export function proxyLogins(env: NodeJS.ProcessEnv): string[] {
  const logins = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap(name => [env[name], env[name.toLowerCase()]]).flatMap((url) => {
    const match = /^(?:[a-z][\w+.-]*:\/\/)?([^\s/@:]+)(?::([^\s/@]*))?@([^\s/]+)/i.exec(url?.trim() ?? '')
    if (!match)
      return []
    const [, name = '', password = '', host = ''] = match
    if (password)
      return [`${name}:${password}`]
    return [`${name}@${host}`, ...(name.length >= MIN_PROXY_TOKEN_CHARS ? [name] : [])]
  })
  return [...new Set(logins.flatMap((login) => {
    try {
      return [login, decodeURIComponent(login)]
    }
    catch {
      return [login]
    }
  }))]
}

const PULLD_MARKER_PATTERN = /<!--\s*pulld:(?:state|overview|finding|reviewed-sha|idempotency|action|dismissed|triage|result|problem):[^>]*-->/gi

function stripStateMarkers(input: string): string {
  let out = input
  let next = out.replace(PULLD_MARKER_PATTERN, '')
  while (next !== out) {
    out = next
    next = out.replace(PULLD_MARKER_PATTERN, '')
  }
  return out
}

export function scrubProposal(proposal: SafeOutputProposal, options: ScrubberOptions = {}): SafeOutputProposal {
  const clean = (s: string) => redactSecrets(s, options)
  const cleanBody = (s: string) => stripStateMarkers(clean(s))
  const cleanRequiredClassificationText = (s: string, maxLen: number): string => {
    const trimmed = cleanBody(s).trim().slice(0, maxLen).trim()
    return trimmed.length > 0 ? trimmed : '[redacted]'
  }
  const cleanOptionalClassificationText = (s: string, maxLen: number): string | undefined => {
    const trimmed = cleanBody(s).trim().slice(0, maxLen).trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  switch (proposal.type) {
    case 'comment':
      return { ...proposal, body: cleanBody(proposal.body) }
    case 'post_review': {
      let scrubbedClassification: Extract<SafeOutputProposal, { type: 'post_review' }>['classification']
      if (proposal.classification !== undefined) {
        const c = proposal.classification
        const scrubbedInvariants = c.architecture.invariantsChecked
          ?.map(item => cleanOptionalClassificationText(item, MAX_CLASSIFICATION_INVARIANT_CHARS))
          .filter((item): item is string => item !== undefined)
        const dedupedInvariants = scrubbedInvariants && scrubbedInvariants.length > 0
          ? [...new Set(scrubbedInvariants)]
          : undefined
        const scrubbedQuestion = c.decisions.question !== undefined
          ? cleanOptionalClassificationText(c.decisions.question, MAX_CLASSIFICATION_TEXT_CHARS)
          : undefined
        const scrubbedBreakGlassReason = c.breakGlass?.reason !== undefined
          ? cleanOptionalClassificationText(c.breakGlass.reason, MAX_CLASSIFICATION_TEXT_CHARS)
          : undefined
        scrubbedClassification = {
          risk: {
            level: c.risk.level,
            reason: cleanRequiredClassificationText(c.risk.reason, MAX_CLASSIFICATION_TEXT_CHARS),
          },
          architecture: {
            status: c.architecture.status,
            reason: cleanRequiredClassificationText(c.architecture.reason, MAX_CLASSIFICATION_TEXT_CHARS),
            ...(dedupedInvariants !== undefined ? { invariantsChecked: dedupedInvariants } : {}),
          },
          decisions: {
            needsHuman: c.decisions.needsHuman,
            ...(c.decisions.hasUnverifiedAssumptions !== undefined ? { hasUnverifiedAssumptions: c.decisions.hasUnverifiedAssumptions } : {}),
            ...(scrubbedQuestion !== undefined ? { question: scrubbedQuestion } : {}),
          },
          ...(c.breakGlass !== undefined
            ? {
                breakGlass: {
                  active: c.breakGlass.active,
                  ...(c.breakGlass.trigger !== undefined ? { trigger: c.breakGlass.trigger } : {}),
                  ...(scrubbedBreakGlassReason !== undefined ? { reason: scrubbedBreakGlassReason } : {}),
                },
              }
            : {}),
        }
      }
      return {
        ...proposal,
        body: cleanBody(proposal.body),
        comments: proposal.comments.map(c => ({ ...c, body: cleanBody(c.body) })),
        ...(proposal.findings !== undefined
          ? {
              findings: proposal.findings.map(f => ({
                ...f,
                summary: cleanBody(f.summary),
                proof: cleanBody(f.proof),
                ...(f.fix !== undefined ? { fix: cleanBody(f.fix) } : {}),
                ...(f.quote !== undefined ? { quote: cleanBody(f.quote) } : {}),
                ...(f.suggestion !== undefined ? { suggestion: cleanBody(f.suggestion) } : {}),
              })),
            }
          : {}),
        ...(scrubbedClassification !== undefined ? { classification: scrubbedClassification } : {}),
      }
    }
    case 'set_labels':
      return proposal
    case 'propose_patch':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
        diff: redactSecrets(proposal.diff, { ...options, stripControlChars: false }),
      }
    case 'create_issue':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
      }
    case 'upsert_issue':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
        ...(proposal.preserveBodyWithMarker !== undefined
          ? {
              preserveBodyWithMarker: {
                key: proposal.preserveBodyWithMarker.key,
                value: proposal.preserveBodyWithMarker.value === null ? null : clean(proposal.preserveBodyWithMarker.value),
              },
            }
          : {}),
      }
    case 'reply_review_comment':
      return {
        ...proposal,
        body: cleanBody(proposal.body),
      }
    case 'enable_auto_merge':
      return proposal
    case 'triage_issue':
      return {
        ...proposal,
        ...(proposal.summary !== undefined ? { summary: cleanBody(proposal.summary) } : {}),
        ...(proposal.questions !== undefined ? { questions: proposal.questions.map(cleanBody) } : {}),
        ...(proposal.plan !== undefined ? { plan: cleanBody(proposal.plan) } : {}),
      }
    case 'update_pr':
      return {
        ...proposal,
        ...(proposal.title !== undefined ? { title: clean(proposal.title) } : {}),
        ...(proposal.body !== undefined ? { body: cleanBody(proposal.body) } : {}),
      }
    case 'report_harness_issue':
      return {
        ...proposal,
        summary: cleanBody(proposal.summary),
        ...(proposal.details !== undefined ? { details: cleanBody(proposal.details) } : {}),
      }
  }
}

export function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars)
    return text
  const suffix = '\n...[truncated]'
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}
