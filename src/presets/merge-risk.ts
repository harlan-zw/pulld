import { isProtectedPath, matchesGlob } from '../profile.ts'

/** Deterministic Ease tier (`0` hardest / blocked .. `5` trivial). */
export type EaseTier = 0 | 1 | 2 | 3 | 4 | 5

export type MergeRisk
  = | { _tag: 'Contained' }
    | { _tag: 'Reviewable', reason: string }
    | { _tag: 'Sensitive', reason: string }

export interface MergeRiskPolicy {
  containedPaths: string[]
  /** Inherited AND-groups of contained path globs; each touched path must match every group. */
  containedPathGroups?: ReadonlyArray<readonly string[]>
  /** Per-file AND-groups resolved across nested folder policies so sibling folders cannot widen restrictions. */
  perFileContainedPaths?: Readonly<Record<string, ReadonlyArray<readonly string[]>>>
  /** Per-file ignore globs resolved from each file's own folder policy chain (never sibling folders). */
  perFileIgnorePaths?: Readonly<Record<string, readonly string[]>>
  maximumChangedFiles: number
  maximumChangedLines: number
  requireTestChange: boolean
  sensitivePaths: string[]
  /** An explicit manifest rule must survive deduplication with the built-in glob. */
  explicitManifestSensitivity?: true
  ignorePaths?: readonly string[]
}

export interface PullRequestFile {
  path: string
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number
  deletions: number
  previousFilename: string | null
  /** A one-step patch bump proven by a complete GitHub manifest hunk. */
  packagePatchVersion?: string
}

export interface MergeRiskFloorOptions {
  /** Extra protected patterns in addition to Pulld's default protected paths. */
  extraProtectedPaths?: readonly string[]
  /** Extra ignore patterns in addition to `policy.ignorePaths`. */
  ignorePaths?: readonly string[]
  /** True when GitHub reports merge conflicts on the pull request head. */
  hasMergeConflicts?: boolean
  /** True when the diff includes binary files that cannot be line-audited. */
  hasBinaryFiles?: boolean
}

export interface MergeRiskFloorResult {
  risk: MergeRisk
  easeFloor: EaseTier
  hasProtectedPaths: boolean
  hasSensitivePaths: boolean
  prodFiles: number
  prodLines: number
  testFiles: number
  lockFiles: number
  /** True when any raw touched path (current or previous, before ignorePaths filtering) is a lockfile. */
  hasLockfiles?: boolean
  isProseOnly: boolean
  /** Never changes merge eligibility or review depth. Such a change can go without a review when its author asks for that. */
  packagePatchVersion?: string
  reasons: string[]
  /** Non-relaxable structural floor reasons that classifierMode: enforce must never relax to Contained. */
  hardFloorReasons?: string[]
}

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const LOCKFILE_PATH = /(?:^|\/)(?:pnpm-lock\.ya?ml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$/i
/** `.mdx` is missing on purpose. It imports and runs code. */
const TEXT_EXTENSION = /\.(?:md|txt)$/i
/**
 * A license or changelog without a text extension, such as `LICENSE-MIT` or `COPYING.LESSER`.
 * The list is closed on purpose: `license.ts` is code, and `bin/LICENSE-check` can be a script.
 * An unknown ending counts as code, because text skips the security pass and can merge without a test.
 */
const LICENSE_OR_CHANGELOG = /(?:^|\/)(?:LICEN[CS]E|COPYING|CHANGELOG)(?:[-_][A-Z\d][A-Z\d_-]*)?(?:\.\d+)*(?:\.(?:rst|adoc|APACHE|BSD|ISC|LESSER|LIB|MIT))?$/
/** Text files that a build tool reads. */
const BUILD_CONFIG_TXT = /(?:^|\/)(?:[^/]*(?:requirements|constraints)[^/]*|requirements\/(?:[^/]+\/)*[^/]+|CMakeLists|meson_options|conanfile)\.txt$/i

export function isTestFilePath(path: string): boolean {
  return TEST_PATH.test(path)
}

export function isLockfilePath(path: string): boolean {
  return LOCKFILE_PATH.test(path)
}

export function isPureTestFile(file: PullRequestFile): boolean {
  return isTestFilePath(file.path) && (file.previousFilename === null || isTestFilePath(file.previousFilename))
}

export function isPureLockfile(file: PullRequestFile): boolean {
  return isLockfilePath(file.path) && (file.previousFilename === null || isLockfilePath(file.previousFilename))
}

/** True only for a file that people read. Such a file skips the security pass and needs no test. */
export function isProsePath(path: string, extraProtectedPaths: readonly string[] = []): boolean {
  if (isProtectedPath(path, extraProtectedPaths) || BUILD_CONFIG_TXT.test(path))
    return false
  return TEXT_EXTENSION.test(path) || LICENSE_OR_CHANGELOG.test(path)
}

function touchedPaths(file: PullRequestFile): string[] {
  return file.previousFilename === null ? [file.path] : [file.path, file.previousFilename]
}

function isIgnoredFile(
  file: PullRequestFile,
  patterns: readonly string[],
  isProtectedOrSensitive: (path: string) => boolean,
): boolean {
  if (patterns.length === 0)
    return false
  const paths = touchedPaths(file)
  if (paths.some(isProtectedOrSensitive))
    return false
  return paths.every(path => patterns.some(pattern => matchesGlob(path, pattern)))
}

/**
 * Deterministic Merge risk + Ease floor computed strictly from changed paths and counts.
 *
 * - Evaluates protected and sensitive paths across ALL raw touched paths (including `previousFilename`)
 *   BEFORE applying ignorePaths or excluding pure test files or lockfiles.
 * - Excludes ignored generated files (when neither protected nor sensitive), pure test files,
 *   and lockfiles from production file/line/move limits.
 * - Exempts pure prose-only pull requests from `requireTestChange`.
 */
export function evaluateMergeRiskFloor(
  files: readonly PullRequestFile[],
  policy: MergeRiskPolicy,
  options: MergeRiskFloorOptions = {},
): MergeRiskFloorResult {
  const reasons: string[] = []
  const extraProtected = options.extraProtectedPaths ?? []
  const ignorePatterns = [...(policy.ignorePaths ?? []), ...(options.ignorePaths ?? [])]
  if (files.length === 0) {
    const reason = 'The pull request changes no file.'
    return {
      risk: { _tag: 'Reviewable', reason },
      easeFloor: 3,
      hasProtectedPaths: false,
      hasSensitivePaths: false,
      prodFiles: 0,
      prodLines: 0,
      testFiles: 0,
      lockFiles: 0,
      hasLockfiles: false,
      isProseOnly: false,
      reasons: [reason],
      hardFloorReasons: [reason],
    }
  }

  const touched = files.flatMap(touchedPaths)
  const protectedPath = touched.find(path => isProtectedPath(path, extraProtected))
  const hasProtectedPaths = protectedPath !== undefined

  const sensitivePath = touched.find(path => policy.sensitivePaths.some(pattern => matchesGlob(path, pattern)))
  const hasSensitivePaths = sensitivePath !== undefined

  const touchedLockfilePath = touched.find(isLockfilePath)
  const hasLockfiles = touchedLockfilePath !== undefined

  const isProtectedOrSensitive = (path: string): boolean =>
    isProtectedPath(path, extraProtected) || policy.sensitivePaths.some(pattern => matchesGlob(path, pattern))

  const effectiveFiles = (ignorePatterns.length > 0 || policy.perFileIgnorePaths !== undefined)
    ? files.filter((file) => {
        const paths = touchedPaths(file)
        if (paths.some(isProtectedOrSensitive))
          return true
        if (policy.perFileIgnorePaths !== undefined) {
          // Each touched path must be ignored by its own folder policy's ignorePaths (plus explicit option ignorePaths).
          return !paths.every((path) => {
            const filePatterns = [...(policy.perFileIgnorePaths![path] ?? []), ...(options.ignorePaths ?? [])]
            return filePatterns.some(pattern => matchesGlob(path, pattern))
          })
        }
        return !isIgnoredFile(file, ignorePatterns, isProtectedOrSensitive)
      })
    : files
  const effectiveTouched = effectiveFiles.flatMap(touchedPaths)

  const testFileEntries = effectiveFiles.filter(isPureTestFile)
  const lockFileEntries = effectiveFiles.filter(isPureLockfile)
  const prodFileEntries = effectiveFiles.filter(file => !isPureTestFile(file) && !isPureLockfile(file))
  const prodLines = prodFileEntries.reduce((total, file) => total + file.additions + file.deletions, 0)
  const isProseOnly = effectiveTouched.length > 0 && effectiveTouched.every(path => isProsePath(path, extraProtected))

  const removedLockfile = lockFileEntries.find(file => file.status === 'removed')
  const testDeletions = testFileEntries.reduce((total, file) => total + file.deletions, 0)
  const removedAnyTest = testFileEntries.some(file => file.status === 'removed')
  const testDeletionRisk = removedAnyTest || (prodFileEntries.length === 0 && testDeletions > 20)
  const addedOrUpdatedTests = testFileEntries.filter(file => file.status !== 'removed' && file.additions > 0)

  const moved = prodFileEntries.find(file => file.status === 'removed' || file.status === 'renamed')
  const hasContainedPathPolicy = policy.perFileContainedPaths !== undefined
    || (policy.containedPathGroups !== undefined && policy.containedPathGroups.length > 0)
    || policy.containedPaths.length > 0
  const outsidePath = hasContainedPathPolicy
    ? effectiveTouched.find((path) => {
        const perFileGroups = policy.perFileContainedPaths?.[path]
        if (perFileGroups !== undefined)
          return perFileGroups.some(group => group.length > 0 && !group.some(pattern => matchesGlob(path, pattern)))
        if (policy.containedPathGroups !== undefined && policy.containedPathGroups.length > 0)
          return policy.containedPathGroups.some(group => group.length > 0 && !group.some(pattern => matchesGlob(path, pattern)))
        if (policy.containedPaths.length > 0)
          return !policy.containedPaths.some(pattern => matchesGlob(path, pattern))
        return false
      })
    : undefined

  const hardFloorReasons: string[] = []
  if (protectedPath !== undefined)
    hardFloorReasons.push(`\`${protectedPath}\` is a protected path.`)
  if (sensitivePath !== undefined)
    hardFloorReasons.push(`\`${sensitivePath}\` is a sensitive path for this repository.`)
  if (policy.maximumChangedFiles > 0 && prodFileEntries.length > policy.maximumChangedFiles * 2)
    hardFloorReasons.push(`The pull request changes ${prodFileEntries.length} files, above the 2x hard limit (${policy.maximumChangedFiles * 2}).`)
  if (policy.maximumChangedLines > 0 && prodLines > policy.maximumChangedLines * 2)
    hardFloorReasons.push(`The pull request changes ${prodLines} lines, above the 2x hard limit (${policy.maximumChangedLines * 2}).`)
  if (moved !== undefined)
    hardFloorReasons.push(`\`${moved.path}\` is ${moved.status}, so something outside the diff may still reference it.`)
  if (removedLockfile !== undefined)
    hardFloorReasons.push(`\`${removedLockfile.path}\` is removed, so dependency resolution requires human review.`)
  if (outsidePath !== undefined)
    hardFloorReasons.push(`\`${outsidePath}\` is outside the paths this repository lets auto-merge cover.`)
  if (testDeletionRisk)
    hardFloorReasons.push('Removing test coverage requires human review.')

  let risk: MergeRisk = { _tag: 'Contained' }
  if (protectedPath !== undefined) {
    const reason = `\`${protectedPath}\` is a protected path.`
    risk = { _tag: 'Sensitive', reason }
    reasons.push(reason)
  }
  else if (sensitivePath !== undefined) {
    const reason = `\`${sensitivePath}\` is a sensitive path for this repository.`
    risk = { _tag: 'Sensitive', reason }
    reasons.push(reason)
  }
  else if (prodFileEntries.length > policy.maximumChangedFiles) {
    const reason = `The pull request changes ${prodFileEntries.length} files, above ${policy.maximumChangedFiles}.`
    risk = { _tag: 'Reviewable', reason }
    reasons.push(reason)
  }
  else if (prodLines > policy.maximumChangedLines) {
    const reason = `The pull request changes ${prodLines} lines, above ${policy.maximumChangedLines}.`
    risk = { _tag: 'Reviewable', reason }
    reasons.push(reason)
  }
  else {
    if (moved !== undefined) {
      const reason = `\`${moved.path}\` is ${moved.status}, so something outside the diff may still reference it.`
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (removedLockfile !== undefined) {
      const reason = `\`${removedLockfile.path}\` is removed, so dependency resolution requires human review.`
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (outsidePath !== undefined) {
      const reason = `\`${outsidePath}\` is outside the paths this repository lets auto-merge cover.`
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    if (risk._tag === 'Contained' && testDeletionRisk) {
      const reason = 'Removing test coverage requires human review.'
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    if (risk._tag === 'Contained' && policy.requireTestChange && !isProseOnly && prodFileEntries.length > 0 && addedOrUpdatedTests.length === 0) {
      const reason = 'No test changed beside the change.'
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
  }

  if (risk._tag === 'Reviewable' && touchedLockfilePath !== undefined)
    hardFloorReasons.push(`\`${touchedLockfilePath}\` is a lockfile and cannot be relaxed by classifier mode.`)

  let easeFloor: EaseTier = 5
  if (prodFileEntries.length > 4 || prodLines > 150)
    easeFloor = Math.min(easeFloor, 4) as EaseTier
  if (risk._tag === 'Reviewable')
    easeFloor = Math.min(easeFloor, 3) as EaseTier
  if (
    (policy.maximumChangedFiles > 0 && prodFileEntries.length > policy.maximumChangedFiles * 2)
    || (policy.maximumChangedLines > 0 && prodLines > policy.maximumChangedLines * 2)
  ) {
    easeFloor = Math.min(easeFloor, 2) as EaseTier
  }
  if (risk._tag === 'Sensitive' || hasProtectedPaths || hasSensitivePaths)
    easeFloor = Math.min(easeFloor, 2) as EaseTier
  if (options.hasBinaryFiles) {
    easeFloor = Math.min(easeFloor, 2) as EaseTier
    reasons.push('Binary file changes require manual review.')
    hardFloorReasons.push('Binary file changes require manual review.')
  }
  if (options.hasMergeConflicts) {
    easeFloor = 0
    reasons.push('Pull request has merge conflicts.')
    hardFloorReasons.push('Pull request has merge conflicts.')
  }

  const version = files[0]?.packagePatchVersion
  const onlyPatchVersions = version !== undefined && hasSensitivePaths && !hasProtectedPaths
    && hardFloorReasons.length === 1 && !policy.explicitManifestSensitivity
    && files.every(file => file.packagePatchVersion === version && !policy.sensitivePaths.some(pattern =>
      pattern !== '**/package.json' && matchesGlob(file.path, pattern)))

  return {
    risk,
    ...(onlyPatchVersions ? { packagePatchVersion: version } : {}),
    easeFloor,
    hasProtectedPaths,
    hasSensitivePaths,
    prodFiles: prodFileEntries.length,
    prodLines,
    testFiles: testFileEntries.length,
    lockFiles: lockFileEntries.length,
    hasLockfiles,
    isProseOnly,
    reasons,
    ...(hardFloorReasons.length > 0 ? { hardFloorReasons } : {}),
  }
}
