import type { ReviewFindingProposal } from '../protocol.ts'
import type { SystemRiskProfile } from './classifier.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './merge-risk.ts'
import type { SpecialistRole } from './policy.ts'
import { isProtectedPath, matchesGlob } from '../profile.ts'
import { findingFingerprint, FOLLOW_UP_CONFIDENCE_FLOOR } from '../review-format.ts'
import { isPureLockfile, isPureTestFile } from './merge-risk.ts'
import { hasAdvisoryFindingRisk, isBlockingFinding, sanitizeConfidence } from './scoring.ts'

export type SecurityPassDecision
  = | { _tag: 'Run', reasons: string[], prompt: string }
    | { _tag: 'Skip', reason: string }

export interface SecurityPassGateInput {
  reviewers: readonly SpecialistRole[]
  files: readonly PullRequestFile[]
  floor: MergeRiskFloorResult
  isAutoMergeCandidate: boolean
  isCveFastTrack?: boolean
  isExternalFork?: boolean
  /** Nobody could confirm that the author belongs to the repository. */
  isOutsideAuthor?: boolean
  /** Paths that the owner protects, beside our own list. */
  protectedPaths?: readonly string[]
  systemProfile?: SystemRiskProfile
}

export type CveFastTrackDecision
  = | { _tag: 'Eligible', advisories: string[], files: string[], reason: string }
    | { _tag: 'Ineligible', reason: string }

export interface CveFastTrackInput {
  title: string
  body?: string
  labels?: readonly string[]
  files: readonly PullRequestFile[]
  isTrustedAuthor: boolean
  hasProtectedPaths: boolean
  ciPassing: boolean
}

const SECURITY_BOUNDARY_PATH_PATTERN = /(?:^|\/)(?:auth|oauth|oidc|jwt|session|token|secret|credential|crypto|cipher|hash|hmac|sign|verify|permission|rbac|acl|policy|sandbox|bwrap|relay|webhook|proxy|middleware|server\/api|api\/|routes\/|workers?\/|billing|payment|stripe|sql|query|migration|database|db\/|schemas?(?:[/.]|$)|exec|spawn|shell|process-runner)/i

const ADVISORY_ID_PATTERN = /\b(?:CVE-\d{4}-\d{4,7}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/gi
const DEPENDENCY_MANIFEST_PATTERN = /(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|pnpm-lock\.ya?ml|package-lock\.json|yarn\.lock|bun\.lockb?)$/i

const FINDING_SEVERITY_RANK: Record<ReviewFindingProposal['severity'], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

function findingMergeImpactRank(finding: ReviewFindingProposal): number {
  if (isBlockingFinding(finding))
    return 5
  if (hasAdvisoryFindingRisk([finding]))
    return 4
  if (finding.severity === 'medium' && sanitizeConfidence(finding.confidence) >= 80)
    return 3
  if (finding.severity !== 'low' && sanitizeConfidence(finding.confidence) >= FOLLOW_UP_CONFIDENCE_FLOOR)
    return 2
  return 1
}

function isStricterFinding(candidate: ReviewFindingProposal, existing: ReviewFindingProposal): boolean {
  const impactDelta = findingMergeImpactRank(candidate) - findingMergeImpactRank(existing)
  if (impactDelta !== 0)
    return impactDelta > 0
  const severityDelta = FINDING_SEVERITY_RANK[candidate.severity] - FINDING_SEVERITY_RANK[existing.severity]
  if (severityDelta !== 0)
    return severityDelta > 0
  return sanitizeConfidence(candidate.confidence) > sanitizeConfidence(existing.confidence)
}

/**
 * Merges findings from a secondary pass (such as a dedicated security review) into primary findings,
 * keeping the stricter/blocking finding whenever two entries share a fingerprint.
 */
export function mergeFindingsPreferringStricter(
  primary: readonly ReviewFindingProposal[],
  secondary: readonly ReviewFindingProposal[],
): { findings: ReviewFindingProposal[], addedOrUpgraded: number } {
  const merged = [...primary]
  const indexByFingerprint = new Map<string, number>()
  for (let i = 0; i < merged.length; i++)
    indexByFingerprint.set(findingFingerprint(merged[i]!), i)

  let addedOrUpgraded = 0
  for (const candidate of secondary) {
    const fp = findingFingerprint(candidate)
    const existingIdx = indexByFingerprint.get(fp)
    if (existingIdx === undefined) {
      indexByFingerprint.set(fp, merged.length)
      merged.push(candidate)
      addedOrUpgraded++
    }
    else if (isStricterFinding(candidate, merged[existingIdx]!)) {
      merged[existingIdx] = candidate
      addedOrUpgraded++
    }
  }
  return { findings: merged, addedOrUpgraded }
}

export function touchesSecurityBoundaryPath(files: readonly PullRequestFile[]): string[] {
  const matched: string[] = []
  for (const file of files) {
    if (isPureTestFile(file) || isPureLockfile(file))
      continue
    if (SECURITY_BOUNDARY_PATH_PATTERN.test(file.path) || (file.previousFilename && SECURITY_BOUNDARY_PATH_PATTERN.test(file.previousFilename)))
      matched.push(file.path)
  }
  return matched
}

export function buildDedicatedSecurityPrompt(
  files: readonly PullRequestFile[],
  systemProfile?: SystemRiskProfile,
): string {
  const boundaryFiles = touchesSecurityBoundaryPath(files).slice(0, 12)
  const parts = [
    'Run an independent defensive security review focused on access control, input validation, and trust-boundary defects.',
    'Check: missing authentication or authorization checks, unsafe query/command/template/HTML/header construction, credential or token exposure, URL/file-path validation, untrusted input parsing, and policy enforcement.',
    'Do not repeat general style or non-security correctness findings. Report one finding per defect class with concrete code-path evidence and a fix.',
  ]
  if (boundaryFiles.length > 0)
    parts.push(`Prioritize boundary files: ${boundaryFiles.join(', ')}.`)
  if (systemProfile?.highCostFailureModes && systemProfile.highCostFailureModes.length > 0)
    parts.push(`System high-cost failure modes: ${systemProfile.highCostFailureModes.join('; ')}.`)
  return parts.join(' ')
}

const COPY_RULES = /(?:^|\/)COPY\.md$/i

/** `COPY.md` holds public words. Most features change it, and no program reads it, so it is no reason alone. */
function protectsMoreThanCopy(input: SecurityPassGateInput): boolean {
  const own = input.protectedPaths ?? []
  const paths = input.files.flatMap(file => file.previousFilename === null ? [file.path] : [file.path, file.previousFilename])
  return input.floor.hasProtectedPaths
    && (!paths.some(path => COPY_RULES.test(path)) || paths.some(path => COPY_RULES.test(path) ? own.some(pattern => matchesGlob(path, pattern)) : isProtectedPath(path, own)))
}

/**
 * Risk-gated decision for running a dedicated second security review pass.
 *
 * Avoids doubling token spend on pure docs, tests, lockfiles, or low-risk internal refactors
 * while ensuring independent threat modeling on boundary changes, forks, sensitive paths,
 * and zero-human auto-merge candidates.
 */
export function shouldRunDedicatedSecurityPass(input: SecurityPassGateInput): SecurityPassDecision {
  if (!input.reviewers.includes('security'))
    return { _tag: 'Skip', reason: 'Security reviewer role is not enabled for this repository.' }

  if (input.files.length === 0)
    return { _tag: 'Skip', reason: 'Pull request changes no files.' }

  if (input.floor.isProseOnly)
    return { _tag: 'Skip', reason: 'Pure prose/documentation pull request.' }

  if (
    input.floor.prodFiles === 0
    && !input.isCveFastTrack
    && !input.floor.hasProtectedPaths
    && !input.floor.hasSensitivePaths
    && !input.isAutoMergeCandidate
  ) {
    return { _tag: 'Skip', reason: 'Only test or lockfile paths changed.' }
  }

  const reasons: string[] = []
  if (input.isCveFastTrack)
    reasons.push('CVE dependency fast-track')
  if (protectsMoreThanCopy(input))
    reasons.push('touches protected paths')
  if (input.floor.hasSensitivePaths)
    reasons.push('touches sensitive paths')
  if (input.isExternalFork)
    reasons.push('external fork pull request')
  else if (input.isOutsideAuthor)
    reasons.push('author outside the repository')
  if (input.isAutoMergeCandidate)
    reasons.push('zero-human auto-merge candidate')

  const boundaryFiles = touchesSecurityBoundaryPath(input.files)
  if (boundaryFiles.length > 0)
    reasons.push(`touches security boundary (${boundaryFiles.slice(0, 3).join(', ')})`)

  if (reasons.length === 0)
    return { _tag: 'Skip', reason: 'No security boundary, sensitive path, outside author, or zero-human auto-merge trigger.' }

  return {
    _tag: 'Run',
    reasons,
    prompt: buildDedicatedSecurityPrompt(input.files, input.systemProfile),
  }
}

/**
 * Evaluates whether a dependency security patch qualifies for the CVE fast-track bucket.
 *
 * Lets verified advisory dependency bumps land quickly without piling up in human review queues,
 * while strictly rejecting any source code edits, protected paths, untrusted authors, or failing CI.
 */
export function evaluateCveDependencyFastTrack(input: CveFastTrackInput): CveFastTrackDecision {
  if (!input.isTrustedAuthor)
    return { _tag: 'Ineligible', reason: 'Author is not trusted for automated security fast-track.' }
  if (input.hasProtectedPaths)
    return { _tag: 'Ineligible', reason: 'Pull request touches protected paths.' }
  if (!input.ciPassing)
    return { _tag: 'Ineligible', reason: 'Required CI checks are not passing.' }
  if (input.files.length === 0)
    return { _tag: 'Ineligible', reason: 'Pull request changes no files.' }

  const combinedText = `${input.title}\n${input.body ?? ''}`
  const advisoryMatches = [...new Set((combinedText.match(ADVISORY_ID_PATTERN) ?? []).map(id => id.toUpperCase()))]

  if (advisoryMatches.length === 0)
    return { _tag: 'Ineligible', reason: 'A verified CVE or GHSA advisory identifier is required for security fast-track.' }

  const nonManifestFile = input.files.find(file =>
    file.status !== 'modified'
    || !DEPENDENCY_MANIFEST_PATTERN.test(file.path)
    || (file.previousFilename !== null && !DEPENDENCY_MANIFEST_PATTERN.test(file.previousFilename)),
  )
  if (nonManifestFile)
    return { _tag: 'Ineligible', reason: `Changed non-manifest or non-modified file \`${nonManifestFile.path}\`.` }

  const hasLockfileChange = input.files.some(file => isPureLockfile(file) && (file.additions > 0 || file.deletions > 0))
  if (!hasLockfileChange)
    return { _tag: 'Ineligible', reason: 'CVE fast-track requires a verified lockfile resolution update.' }

  return {
    _tag: 'Eligible',
    advisories: advisoryMatches,
    files: input.files.map(file => file.path),
    reason: `Verified security dependency update (${advisoryMatches.join(', ')}) changing manifests and lockfile only with green CI.`,
  }
}
