import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { SafeOutputProposal, SafeOutputType } from './protocol.ts'
import type {
  PublishedOutput,
  PublisherContext,
  SafeOutputsPublisher,
  SafePublisherOptions,
  TrustedStateAuthorOptions,
} from './publisher/types.ts'
import type { Result, TaskFailure } from './types.ts'
import { verifyGitCommitRangeBinaryStatus } from './action/state.ts'
import { containsRawProposalsPayload } from './drivers/proposals.ts'
import { createGitHubAppAuth, githubObject, parseRepositoryName } from './github-auth.ts'
import { createGitHubRestHelper } from './github.ts'
import { isProtectedPath } from './profile.ts'
import { isValidStateKey, normalizeStateKey } from './protocol.ts'
import {
  publishComment,
  publishCreateIssue,
  publishSetLabels,
  publishTriageIssue,
  publishUpsertIssue,
} from './publisher/issue.ts'
import {
  extractPatchPaths,
  isAuthorizedExistingPatchPr,
  publishProposePatch,
  resolvePatchBranchName,
} from './publisher/patch.ts'
import {
  publishEnableAutoMerge,
  publishPostReview,
  publishReplyReviewComment,
  publishUpdatePr,
} from './publisher/review.ts'
import {
  formatIdempotencyMarker,
  formatPatchMarker,
  formatStateMarker,
  isTrustedBotAuthor,
  isTrustedMaintainerAuthor,
  isTrustedStateAuthor,
  isUnsafeRawDiffPath,
  MAX_STATE_ISSUE_PAGES,
} from './publisher/types.ts'
import { scrubProposal } from './scrubber.ts'
import { err, ok } from './types.ts'

export { checkHazardousYaml, checkManifestChange, isGuardedManifestPath } from './manifest-guard.ts'
export type { ManifestGuardOptions } from './manifest-guard.ts'
export { extractPatchPaths, isAuthorizedExistingPatchPr, resolvePatchBranchName }
export {
  formatIdempotencyMarker,
  formatPatchMarker,
  formatStateMarker,
  isTrustedBotAuthor,
  isTrustedMaintainerAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
}
export type {
  PublishedOutput,
  SafeOutputsPublisher,
  SafePublisherOptions,
  TrustedStateAuthorOptions,
}

export function validateProposalPolicy(
  proposal: SafeOutputProposal,
  options: {
    allowedOutputs: readonly SafeOutputType[]
    protectedPaths?: readonly string[]
    allowedStateKey?: string
    allowedTargetNumbers?: readonly number[]
    requirePatchTargetPrNumber?: number
  },
): Result<void, TaskFailure> {
  if (proposal.type !== 'report_harness_issue' && !options.allowedOutputs.includes(proposal.type)) {
    return err({
      _tag: 'Authorization',
      message: `Output type "${proposal.type}" is not permitted by allowedOutputs.`,
    })
  }

  if (proposal.type === 'comment' && containsRawProposalsPayload(proposal.body)) {
    return err({
      _tag: 'Configuration',
      message: 'Comment proposal cannot contain raw pulld-proposals JSON payloads.',
    })
  }

  if (proposal.type === 'propose_patch') {
    const normalizedDiff = proposal.diff.replace(/\r\n/g, '\n')
    if (/^GIT binary patch$/m.test(normalizedDiff)) {
      return err({
        _tag: 'Authorization',
        message: 'Patch proposal cannot contain binary patches (GIT binary patch).',
      })
    }
    const modeHeaderPattern = /^(?:(?:(?:new|deleted)(?: file)?|old) mode|index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64})[ \t]+([0-7]+)[ \t]*$/gim
    for (const match of normalizedDiff.matchAll(modeHeaderPattern)) {
      const modeStr = match[1]!
      const modeVal = Number.parseInt(modeStr, 8)
      if ((modeVal & 0o170000) === 0o120000) {
        return err({
          _tag: 'Authorization',
          message: `Patch proposal cannot create or modify symlinks (mode ${modeStr}).`,
        })
      }
      if ((modeVal & 0o170000) === 0o160000) {
        return err({
          _tag: 'Authorization',
          message: `Patch proposal cannot create or modify gitlinks (mode ${modeStr}).`,
        })
      }
      if (modeVal !== 0o100644 && modeVal !== 0o100755) {
        return err({
          _tag: 'Authorization',
          message: `Patch proposal cannot use non-regular file mode (${modeStr}).`,
        })
      }
    }
    const paths = extractPatchPaths(proposal.diff)
    if (paths.length === 0) {
      return err({
        _tag: 'Configuration',
        message: 'Patch proposal diff modifies no files.',
      })
    }
    const blocked = paths.filter(path => isUnsafeRawDiffPath(path) || isProtectedPath(path, options.protectedPaths))
    if (blocked.length > 0) {
      return err({
        _tag: 'Authorization',
        message: `Patch proposal touches protected path(s): ${blocked.join(', ')}.`,
      })
    }
  }

  if (proposal.type === 'upsert_issue') {
    const normalizedProposalKey = normalizeStateKey(proposal.stateKey)
    if (!isValidStateKey(normalizedProposalKey)) {
      return err({
        _tag: 'Configuration',
        message: `Invalid stateKey for upsert_issue: "${proposal.stateKey}".`,
      })
    }
    const normalizedAllowedKey = options.allowedStateKey ? normalizeStateKey(options.allowedStateKey) : ''
    if (!normalizedAllowedKey || !isValidStateKey(normalizedAllowedKey)) {
      return err({
        _tag: 'Authorization',
        message: 'upsert_issue requires allowedStateKey to be configured for this job.',
      })
    }
    if (normalizedProposalKey !== normalizedAllowedKey) {
      return err({
        _tag: 'Authorization',
        message: `upsert_issue stateKey "${normalizedProposalKey}" does not match allowedStateKey "${normalizedAllowedKey}".`,
      })
    }
  }

  if (options.allowedTargetNumbers !== undefined) {
    if (proposal.type === 'comment' && !options.allowedTargetNumbers.includes(proposal.number)) {
      return err({
        _tag: 'Authorization',
        message: `comment target #${proposal.number} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'post_review' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `post_review target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'reply_review_comment' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `reply_review_comment target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'set_labels' && !options.allowedTargetNumbers.includes(proposal.number)) {
      return err({
        _tag: 'Authorization',
        message: `set_labels target #${proposal.number} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'enable_auto_merge' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `enable_auto_merge target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'propose_patch' && proposal.targetPrNumber !== undefined && !options.allowedTargetNumbers.includes(proposal.targetPrNumber)) {
      return err({
        _tag: 'Authorization',
        message: `propose_patch target #${proposal.targetPrNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'triage_issue' && !options.allowedTargetNumbers.includes(proposal.issueNumber)) {
      return err({
        _tag: 'Authorization',
        message: `triage_issue target #${proposal.issueNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'update_pr' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `update_pr target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
  }

  if (options.requirePatchTargetPrNumber !== undefined && proposal.type === 'propose_patch') {
    if (proposal.targetPrNumber !== options.requirePatchTargetPrNumber) {
      return err({
        _tag: 'Authorization',
        message: `propose_patch must set targetPrNumber to #${options.requirePatchTargetPrNumber} for automatic repair.`,
      })
    }
  }

  return ok(undefined)
}

function unwrapGraphqlData(raw: unknown): Result<Record<string, unknown> | null, TaskFailure> {
  const payload = githubObject(raw)
  if (!payload)
    return ok(null)
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors
      .map(githubObject)
      .map(item => (typeof item?.message === 'string' ? item.message.trim() : ''))
      .filter(message => message.length > 0)
    const combined = messages.join('; ') || 'unknown GraphQL error'
    const isAuth = payload.errors.some((entry) => {
      const errorType = typeof githubObject(entry)?.type === 'string' ? String(githubObject(entry)?.type).toUpperCase() : ''
      return errorType === 'FORBIDDEN' || errorType === 'UNAUTHORIZED'
    })
    return err({
      _tag: isAuth ? 'Authorization' : 'Permanent',
      message: `GitHub GraphQL error: ${combined}.`,
    })
  }
  if ('data' in payload)
    return ok(githubObject(payload.data))
  return ok(payload)
}

export function createSafeOutputsPublisher(options: SafePublisherOptions): SafeOutputsPublisher {
  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')

  let derivedAppAuth: GitHubAppAuth | undefined = options.appAuth
  if (!derivedAppAuth && options.identity?.appId && options.identity?.privateKey) {
    derivedAppAuth = createGitHubAppAuth({
      appId: options.identity.appId,
      privateKey: options.identity.privateKey,
      fetch: fetchFn,
      apiUrl: apiBase,
    })
  }

  const github = createGitHubRestHelper({
    repository: options.repository,
    ...(options.token ? { token: options.token } : {}),
    ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
    apiUrl: apiBase,
    fetch: fetchFn,
    missingCredentialsMessage: 'GitHub credentials are required to publish safe outputs.',
  })

  const effectiveIdempotencyKey = options.idempotencyKey ?? (options.jobId ? `job-${options.jobId}` : undefined)
  const marker = effectiveIdempotencyKey ? formatIdempotencyMarker(effectiveIdempotencyKey) : undefined

  let resolvedAppActorLogin: string | undefined
  let appActorLoginAttempted = false
  const publishedBranchAliases = new Map<string, string>()
  const publishedLocalBranches = new Set<string>()

  const resolveTrustOptions = async (signal?: AbortSignal): Promise<TrustedStateAuthorOptions> => {
    const trustAppId = derivedAppAuth?.appId ?? options.identity?.appId
    let actorLogin = options.identity?.actorLogin?.trim() || undefined
    if (!actorLogin && derivedAppAuth) {
      if (!appActorLoginAttempted) {
        appActorLoginAttempted = true
        const appIdentity = await derivedAppAuth.identity(signal).catch(() =>
          err<TaskFailure>({ _tag: 'Transient', message: 'GitHub App identity lookup failed.' }),
        )
        if (appIdentity._tag === 'Ok') {
          const slug = appIdentity.value.slug.trim()
          if (slug.length > 0)
            resolvedAppActorLogin = slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`
        }
      }
      actorLogin = resolvedAppActorLogin
    }
    return {
      ...(actorLogin ? { actorLogin } : {}),
      ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
    }
  }

  const githubGraphql = async (
    access: GitHubAccess,
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Result<Record<string, unknown> | null, TaskFailure>> => {
    if (options.graphql) {
      const custom = await options.graphql(query, variables, signal)
      if (custom._tag === 'Err')
        return custom
      return unwrapGraphqlData(custom.value)
    }
    const response = await github.request(access, '/graphql', {
      method: 'POST',
      body: variables === undefined ? { query } : { query, variables },
      signal,
    })
    if (response._tag === 'Err')
      return response
    return unwrapGraphqlData(response.value.data)
  }

  const publish = async (
    rawProposal: SafeOutputProposal,
    signal?: AbortSignal,
  ): Promise<Result<PublishedOutput, TaskFailure>> => {
    const parsedRepo = parseRepositoryName(options.repository)
    if (parsedRepo._tag === 'Err')
      return parsedRepo

    const policyOptions = {
      allowedOutputs: options.allowedOutputs,
      ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
      ...(options.allowedStateKey ? { allowedStateKey: options.allowedStateKey } : {}),
      ...(options.allowedTargetNumbers !== undefined ? { allowedTargetNumbers: options.allowedTargetNumbers } : {}),
      ...(options.requirePatchTargetPrNumber !== undefined ? { requirePatchTargetPrNumber: options.requirePatchTargetPrNumber } : {}),
    }

    const rawPolicy = validateProposalPolicy(rawProposal, policyOptions)
    if (rawPolicy._tag === 'Err')
      return rawPolicy

    const scrubbed = scrubProposal(
      rawProposal,
      options.privateDetails ? { privateDetails: options.privateDetails } : {},
    )

    const scrubbedPolicy = validateProposalPolicy(scrubbed, policyOptions)
    if (scrubbedPolicy._tag === 'Err')
      return scrubbedPolicy

    const ctx: PublisherContext = {
      options: options.verifyBinaryStatus
        ? options
        : { ...options, verifyBinaryStatus: verifyGitCommitRangeBinaryStatus },
      owner: parsedRepo.value.owner,
      name: parsedRepo.value.name,
      repoPath: `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`,
      marker,
      github,
      githubGraphql,
      resolveTrustOptions,
      publishedBranchAliases,
      publishedLocalBranches,
    }

    switch (scrubbed.type) {
      case 'comment':
        return publishComment(ctx, scrubbed, signal)
      case 'post_review':
        return publishPostReview(ctx, scrubbed, signal)
      case 'reply_review_comment':
        return publishReplyReviewComment(ctx, scrubbed, signal)
      case 'enable_auto_merge':
        return publishEnableAutoMerge(ctx, scrubbed, signal)
      case 'triage_issue':
        return publishTriageIssue(ctx, scrubbed, signal)
      case 'update_pr':
        return publishUpdatePr(ctx, scrubbed, signal)
      case 'set_labels':
        return publishSetLabels(ctx, scrubbed, signal)
      case 'create_issue':
        return publishCreateIssue(ctx, scrubbed, signal)
      case 'upsert_issue':
        return publishUpsertIssue(ctx, scrubbed, signal)
      case 'propose_patch':
        return publishProposePatch(ctx, scrubbed, signal)
      case 'report_harness_issue':
        return ok({
          type: 'report_harness_issue',
          category: scrubbed.category,
          summary: scrubbed.summary,
          ...(scrubbed.details !== undefined ? { details: scrubbed.details } : {}),
        })
    }
  }

  return {
    publish,
    async publishAll(proposals, signal) {
      const results: PublishedOutput[] = []
      for (const proposal of proposals) {
        const res = await publish(proposal, signal)
        if (res._tag === 'Err')
          return res
        results.push(res.value)
      }
      return ok(results)
    },
  }
}
