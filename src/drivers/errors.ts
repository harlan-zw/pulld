import { homedir } from 'node:os'

const CONTENT_POLICY_REFUSAL_RE = new RegExp(
  [
    // OpenAI / Codex Daybreak cybersecurity safeguard & moderation refusals
    'flagged for possible cybersecurity risk',
    'apply for daybreak access',
    'more cyber permissive safeguards',
    'content_policy_violation',
    '(?<![/.-])\\bcontent_filter\\b',
    '(?:output |response |request |content )?(?:was )?(?:blocked|flagged|rejected|filtered) (?:by|due to|as a result of) (?:the |our )?(?:safety|content) (?:system|policy|filter(?:ing)?|settings)',
    'violat(?:es?|ing) (?:our |openai\'?s? |anthropic\'?s? |google\'?s? )?(?:acceptable )?(?:usage|content|safety) polic(?:y|ies)',
    // Google / Gemini / Antigravity safety blocks
    '\\bPROHIBITED_CONTENT\\b',
    '\\bSAFETY_BLOCK\\b',
    'finish_?reason["\':=\\s]+(?:SAFETY|PROHIBITED_CONTENT|RECITATION|SPII)',
  ].join('|'),
  'i',
)

/** A daemon failure can reach a public log. Do not name the home folder there. */
export function hideHomeFolder(text: string): string {
  const home = homedir()
  return home.length > 1 ? text.replaceAll(home, '~') : text
}

/** Returns true when a failed driver diagnostic indicates a provider content-policy or safety refusal. */
export function isContentPolicyRefusal(diagnostic: string): boolean {
  return CONTENT_POLICY_REFUSAL_RE.test(diagnostic)
}

/**
 * True when a provider limits one request, the last minute or its own load, and not the plan.
 * A very large change can reach such a limit alone and fails again after any wait, so it is no proof of a used-up plan.
 */
export function isRequestLimit(text: string): boolean {
  return /too large|per[ _-]?min|input_token_count|token rate limit|long context|1M context|not your usage limit/i.test(text)
}
