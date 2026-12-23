import type { SafeOutputType } from './protocol.ts'

const FORMATS: Record<Exclude<SafeOutputType, 'post_review'>, string> = {
  comment: '{"type":"comment","target":"issue"|"pr","number":<int>,"body":"<markdown>"}',
  reply_review_comment: '{"type":"reply_review_comment","prNumber":<int>,"commentId":<int>,"body":"<markdown>"}',
  set_labels: '{"type":"set_labels","number":<int>,"add":["<label>"],"remove":["<label>"]}',
  propose_patch: [
    'To update an open pull request, name it and no base: {"type":"propose_patch","title":"<title>","body":"<markdown>","diff":"<optional unified diff; auto-captured from workspace edits if omitted>","targetPrNumber":<int>}',
    '  To open a new pull request, use this form instead: {"type":"propose_patch","title":"<title>","body":"<markdown>","diff":"<optional unified diff; auto-captured from workspace edits if omitted>","branchName":"<optional branch>","baseBranch":"<parent-branch>","draft":false}',
  ].join('\n'),
  create_issue: '{"type":"create_issue","title":"<title>","body":"<markdown>","labels":["<label>"]}',
  upsert_issue: '{"type":"upsert_issue","stateKey":"<key>","title":"<title>","body":"<markdown>","state":"open"|"closed","labels":["<label>"]}',
  enable_auto_merge: '{"type":"enable_auto_merge","prNumber":<int>,"mergeMethod":"SQUASH"|"MERGE"|"REBASE"}',
  triage_issue: '{"type":"triage_issue","issueNumber":<int>,"outcome":"ready"|"needs_info"|"needs_spec"|"duplicate","duplicateOf":<optional int>,"worth":<0-5>,"ease":<0-5>,"summary":"<optional summary>","questions":["<optional question>"],"plan":"<optional markdown plan>","labels":["<optional label>"],"showImplementCheckbox":false}',
  update_pr: '{"type":"update_pr","prNumber":<int>,"title":"<optional single-line title>","body":"<optional markdown body>"}',
  report_harness_issue: '{"type":"report_harness_issue","category":"missing_file"|"tool_failure"|"credential"|"sandbox"|"config"|"other","summary":"<name what is broken>","details":"<optional diagnostic details; never include secret values or raw credentials>"}',
}

export function asksForClassification(classifierMode: unknown): boolean {
  return classifierMode === 'observe' || classifierMode === 'enforce'
}

function reviewFormat(withClassification: boolean): string {
  const classification = withClassification
    ? '"classification":{"risk":{"level":"low"|"medium"|"high","reason":"<1 sentence>"},"architecture":{"status":"preserved"|"concern"|"violated","reason":"<1 sentence>","invariantsChecked":["<optional>"]},"decisions":{"needsHuman":<bool>,"hasUnverifiedAssumptions":<bool>,"question":"<optional>"},"breakGlass":{"active":<bool>,"trigger":"revert"|"incident_label","reason":"<optional>"}},'
    : ''
  return `{"type":"post_review","prNumber":<int>,"event":"COMMENT","body":"","value":<0-100>,"valueSignals":{"impact":<0-100>,"craft":<0-100>,"proof":<0-100>},"visionFit":"Aligned"|"Reconsider"|"Misaligned","scopeFit":"Focused"|"BatchedFollowUp"|"ScopeCreep"|"WrongPremise",${classification}"findings":[{"summary":"<short title>","proof":"<1-2 factual sentences>","fix":"<1 short imperative sentence>","severity":"critical"|"high"|"medium"|"low","confidence":<0-100>,"path":"<repo-relative file>","line":<int>,"quote":"<exact text of that line>","side":"RIGHT"|"LEFT","scope":"change"|"existing"|"unknown","suggestion":"<optional code>"}],"comments":[]}`
}

/** One output type as every prompt shows it to an agent. The daemon and the relay read answers with the same rules, so they show the same format. */
export function outputFormat(type: SafeOutputType, withClassification: boolean): string {
  return `- ${type}: ${type === 'post_review' ? reviewFormat(withClassification) : FORMATS[type]}`
}
