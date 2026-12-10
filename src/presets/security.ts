import type { ReviewFindingProposal } from '../protocol.ts'
import type { SystemRiskProfile } from './classifier.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './merge-risk.ts'
import type { SpecialistRole } from './policy.ts'
import { parse as parseYaml } from 'yaml'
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
  /** Structural pre-check mode before fetching full base/head manifest contents. Never use for final eligibility. */
  skipManifestContentCheck?: boolean
}

const SECURITY_BOUNDARY_PATH_PATTERN = /(?:^|\/)(?:auth|oauth|oidc|jwt|session|token|secret|credential|crypto|cipher|hash|hmac|sign|verify|permission|rbac|acl|policy|sandbox|bwrap|relay|webhook|proxy|middleware|server\/api|api\/|routes\/|workers?\/|billing|payment|stripe|sql|query|migration|database|db\/|schema|exec|spawn|shell|process-runner)/i

const ADVISORY_ID_PATTERN = /\b(?:CVE-\d{4}-\d{4,7}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/gi
const DEPENDENCY_MANIFEST_PATTERN = /(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|pnpm-lock\.ya?ml|package-lock\.json|yarn\.lock|bun\.lockb?)$/i
const PACKAGE_JSON_PATH_PATTERN = /(?:^|\/)package\.json$/i
const PNPM_WORKSPACE_PATH_PATTERN = /(?:^|\/)pnpm-workspace\.yaml$/i
const STRICT_SEMVER_RANGE_PATTERN = /^(?:\^|~|>=?|<=?)?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i
const ALLOWED_PACKAGE_JSON_DEP_SECTIONS = new Set([
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
])
const ALLOWED_WORKSPACE_YAML_DEP_SECTIONS = new Set([
  'catalog',
  'catalogs',
  'overrides',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right))
    return true
  if (typeof left !== typeof right || left === null || right === null)
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length)
      return false
    return left.every((item, idx) => deepJsonEqual(item, right[idx]))
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length)
      return false
    return leftKeys.every(key => Object.hasOwn(right, key) && deepJsonEqual(left[key], right[key]))
  }
  return false
}

function verifyFlatSemverMapDiff(
  baseMap: unknown,
  headMap: unknown,
  label: string,
): { ok: true, changedCount: number } | { ok: false, reason: string } {
  const baseRec = baseMap === undefined ? {} : baseMap
  const headRec = headMap === undefined ? {} : headMap
  if (!isPlainRecord(baseRec) || !isPlainRecord(headRec))
    return { ok: false, reason: `Section "${label}" must remain a key-to-semver object.` }

  let changedCount = 0
  const allKeys = new Set([...Object.keys(baseRec), ...Object.keys(headRec)])
  for (const key of allKeys) {
    const prev = baseRec[key]
    const next = headRec[key]
    if (deepJsonEqual(prev, next))
      continue
    if (next === undefined) {
      changedCount++
      continue
    }
    if (typeof next !== 'string' || !STRICT_SEMVER_RANGE_PATTERN.test(next.trim()))
      return { ok: false, reason: `Section "${label}" entry "${key}" is not a strict semver range.` }
    changedCount++
  }
  return { ok: true, changedCount }
}

function verifyParsedManifestDependencyDiff(file: PullRequestFile): string | null {
  if (isPureLockfile(file))
    return null
  if (typeof file.baseContent !== 'string' || typeof file.headContent !== 'string')
    return `Dependency manifest "${file.path}" base/head contents are unavailable; cannot verify dependency-only update.`

  if (PACKAGE_JSON_PATH_PATTERN.test(file.path)) {
    let baseObj: unknown
    let headObj: unknown
    try {
      baseObj = JSON.parse(file.baseContent)
      headObj = JSON.parse(file.headContent)
    }
    catch {
      return `Dependency manifest "${file.path}" could not be parsed as valid JSON.`
    }
    if (!isPlainRecord(baseObj) || !isPlainRecord(headObj))
      return `Dependency manifest "${file.path}" root must be a JSON object.`

    let totalChanges = 0
    const allKeys = new Set([...Object.keys(baseObj), ...Object.keys(headObj)])
    for (const key of allKeys) {
      if (deepJsonEqual(baseObj[key], headObj[key]))
        continue
      if (!ALLOWED_PACKAGE_JSON_DEP_SECTIONS.has(key))
        return `Dependency manifest "${file.path}" modifies non-dependency field "${key}".`
      const diff = verifyFlatSemverMapDiff(baseObj[key], headObj[key], `${file.path}#${key}`)
      if (!diff.ok)
        return diff.reason
      totalChanges += diff.changedCount
    }
    return totalChanges > 0 ? null : `Dependency manifest "${file.path}" contains no verifiable dependency version change.`
  }

  if (PNPM_WORKSPACE_PATH_PATTERN.test(file.path)) {
    let baseObj: unknown
    let headObj: unknown
    try {
      baseObj = parseYaml(file.baseContent)
      headObj = parseYaml(file.headContent)
    }
    catch {
      return `Workspace manifest "${file.path}" could not be parsed as valid YAML.`
    }
    if (!isPlainRecord(baseObj) || !isPlainRecord(headObj))
      return `Workspace manifest "${file.path}" root must be a YAML mapping.`

    let totalChanges = 0
    const allKeys = new Set([...Object.keys(baseObj), ...Object.keys(headObj)])
    for (const key of allKeys) {
      if (deepJsonEqual(baseObj[key], headObj[key]))
        continue
      if (!ALLOWED_WORKSPACE_YAML_DEP_SECTIONS.has(key))
        return `Workspace manifest "${file.path}" modifies non-dependency field "${key}".`
      if (key === 'catalogs') {
        const baseCats = baseObj[key] === undefined ? {} : baseObj[key]
        const headCats = headObj[key] === undefined ? {} : headObj[key]
        if (!isPlainRecord(baseCats) || !isPlainRecord(headCats))
          return `Workspace manifest "${file.path}" catalogs must be a mapping.`
        for (const catKey of new Set([...Object.keys(baseCats), ...Object.keys(headCats)])) {
          if (deepJsonEqual(baseCats[catKey], headCats[catKey]))
            continue
          const diff = verifyFlatSemverMapDiff(baseCats[catKey], headCats[catKey], `${file.path}#catalogs.${catKey}`)
          if (!diff.ok)
            return diff.reason
          totalChanges += diff.changedCount
        }
      }
      else {
        const diff = verifyFlatSemverMapDiff(baseObj[key], headObj[key], `${file.path}#${key}`)
        if (!diff.ok)
          return diff.reason
        totalChanges += diff.changedCount
      }
    }
    return totalChanges > 0 ? null : `Workspace manifest "${file.path}" contains no verifiable dependency version change.`
  }

  return `Unsupported manifest path "${file.path}" for CVE dependency fast-track.`
}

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
    'Run an independent deep security review focused strictly on exploitable vulnerabilities and trust-boundary defects.',
    'Check: authentication and authorization bypass, injection (SQL/command/template/XSS/header), secret or token exposure, SSRF and path traversal, untrusted input parsing, privilege escalation, and policy bypass.',
    'Do not repeat general style or non-security correctness findings. Report one finding per vulnerability class with concrete exploit proof and fix.',
  ]
  if (boundaryFiles.length > 0)
    parts.push(`Prioritize boundary files: ${boundaryFiles.join(', ')}.`)
  if (systemProfile?.highCostFailureModes && systemProfile.highCostFailureModes.length > 0)
    parts.push(`System high-cost failure modes: ${systemProfile.highCostFailureModes.join('; ')}.`)
  return parts.join(' ')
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

  if (input.floor.prodFiles === 0 && !input.isCveFastTrack)
    return { _tag: 'Skip', reason: 'Only test or lockfile paths changed.' }

  const reasons: string[] = []
  if (input.isCveFastTrack)
    reasons.push('CVE dependency fast-track')
  if (input.floor.hasProtectedPaths)
    reasons.push('touches protected paths')
  if (input.floor.hasSensitivePaths)
    reasons.push('touches sensitive paths')
  if (input.isExternalFork)
    reasons.push('external fork pull request')
  if (input.isAutoMergeCandidate)
    reasons.push('zero-human auto-merge candidate')

  const boundaryFiles = touchesSecurityBoundaryPath(input.files)
  if (boundaryFiles.length > 0)
    reasons.push(`touches security boundary (${boundaryFiles.slice(0, 3).join(', ')})`)

  if (reasons.length === 0)
    return { _tag: 'Skip', reason: 'No security boundary, sensitive path, external fork, or zero-human auto-merge trigger.' }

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

  if (!input.skipManifestContentCheck) {
    for (const file of input.files) {
      const manifestIssue = verifyParsedManifestDependencyDiff(file)
      if (manifestIssue !== null)
        return { _tag: 'Ineligible', reason: manifestIssue }
    }
  }

  return {
    _tag: 'Eligible',
    advisories: advisoryMatches,
    files: input.files.map(file => file.path),
    reason: `Verified security dependency update (${advisoryMatches.join(', ')}) changing manifests and lockfile only with green CI.`,
  }
}
