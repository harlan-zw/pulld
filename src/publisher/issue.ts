import type { SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PublishedOutput, PublisherContext } from './types.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { evaluateIssueScore } from '../presets/scoring.ts'
import { applyStateBodyMarker, isValidStateKey, normalizeStateKey } from '../protocol.ts'
import { formatTriageMarker, renderIssueTriageComment } from '../review-format.ts'
import { neutralizeGitHubMarkdown, neutralizeGitHubTitle } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import {
  decorateBody,
  formatStateMarker,
  isTrustedBotAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
} from './types.ts'

const SAFE_UPSERT_ISSUE_MARKERS: readonly RegExp[] = [
  /<!--\s*pulld:perf-opportunity:[^:\s<>]+:\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?\s*-->/gi,
  /<!--\s*pulld:checkin-sha:[0-9a-f]{7,40}\s*-->/gi,
  /<!--\s*pulld:state-data:[\w.-]{1,64}:[^\n<>]{0,256}-->/gi,
]

export async function publishComment(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'comment' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, marker, github } = ctx
  const safeBody = neutralizeGitHubMarkdown(proposal.body, { mode: 'comment', repository: ctx.options.repository })
  const body = decorateBody(safeBody, [marker], options.identity?.disclosure)
  if (marker) {
    const trustOptions = await ctx.resolveTrustOptions(signal)
    const listed = await github.request('comment', `${repoPath}/issues/${proposal.number}/comments?per_page=100`, { signal })
    if (listed._tag === 'Err')
      return listed
    if (Array.isArray(listed.value.data)) {
      const existing = listed.value.data
        .map(githubObject)
        .find(item =>
          item !== null
          && githubId(item.id)
          && typeof item.body === 'string'
          && item.body.includes(marker)
          && isTrustedBotAuthor(item, trustOptions),
        )
      if (existing && githubId(existing.id)) {
        const updated = await github.request('comment', `${repoPath}/issues/comments/${existing.id}`, {
          method: 'PATCH',
          body: { body },
          signal,
        })
        if (updated._tag === 'Err')
          return updated
        const obj = githubObject(updated.value.data)
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({ type: 'comment', id: existing.id, ...(url ? { url } : {}), updated: true })
      }
    }
  }
  const created = await github.request('comment', `${repoPath}/issues/${proposal.number}/comments`, {
    method: 'POST',
    body: { body },
    signal,
  })
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const id = githubId(obj?.id) ? obj.id : 0
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return ok({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
}

export async function publishSetLabels(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'set_labels' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { repoPath, github } = ctx
  const added = proposal.add ?? []
  const removed = proposal.remove ?? []
  if (added.length > 0) {
    const res = await github.request('comment', `${repoPath}/issues/${proposal.number}/labels`, {
      method: 'POST',
      body: { labels: added },
      signal,
    })
    if (res._tag === 'Err')
      return res
  }
  for (const label of removed) {
    const res = await github.request('comment', `${repoPath}/issues/${proposal.number}/labels/${encodeURIComponent(label)}`, {
      method: 'DELETE',
      signal,
    })
    if (res._tag === 'Err' && res.error.message !== 'GitHub returned HTTP 404.')
      return res
  }
  return ok({ type: 'set_labels', number: proposal.number, added: [...added], removed: [...removed] })
}

export async function publishCreateIssue(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'create_issue' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, marker, github } = ctx
  const safeTitle = neutralizeGitHubTitle(proposal.title)
  const safeBody = neutralizeGitHubMarkdown(proposal.body, { mode: 'comment', repository: ctx.options.repository })
  const body = decorateBody(safeBody, [marker], options.identity?.disclosure)
  if (marker) {
    const trustOptions = await ctx.resolveTrustOptions(signal)
    const listed = await github.request('comment', `${repoPath}/issues?state=open&per_page=100`, { signal })
    if (listed._tag === 'Err')
      return listed
    if (Array.isArray(listed.value.data)) {
      const existing = listed.value.data
        .map(githubObject)
        .find(item =>
          item !== null
          && !('pull_request' in item)
          && githubId(item.number)
          && typeof item.body === 'string'
          && item.body.includes(marker)
          && isTrustedStateAuthor(item, trustOptions),
        )
      if (existing && githubId(existing.number)) {
        const url = typeof existing.html_url === 'string' ? existing.html_url : undefined
        return ok({ type: 'create_issue', number: existing.number, ...(url ? { url } : {}), created: false })
      }
    }
  }
  const created = await github.request('comment', `${repoPath}/issues`, {
    method: 'POST',
    body: {
      title: safeTitle,
      body,
      ...(proposal.labels ? { labels: proposal.labels } : {}),
    },
    signal,
  })
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const number = githubId(obj?.number) ? obj.number : 0
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return ok({ type: 'create_issue', number, ...(url ? { url } : {}), created: true })
}

export async function publishUpsertIssue(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'upsert_issue' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, marker, github } = ctx
  const stateKey = normalizeStateKey(proposal.stateKey)
  if (!isValidStateKey(stateKey)) {
    return err({
      _tag: 'Configuration',
      message: `Invalid stateKey for upsert_issue: "${proposal.stateKey}".`,
    })
  }
  const stateMarker = formatStateMarker(stateKey)
  const safeTitle = neutralizeGitHubTitle(proposal.title)
  const safeBody = neutralizeGitHubMarkdown(proposal.body, {
    mode: 'comment',
    repository: ctx.options.repository,
    preserveHtmlCommentPatterns: SAFE_UPSERT_ISSUE_MARKERS,
  })
  const body = decorateBody(safeBody, [stateMarker, marker], options.identity?.disclosure)
  const trustOptions = await ctx.resolveTrustOptions(signal)

  let existing: Record<string, unknown> | undefined
  const listedRes = await github.paginate(
    'comment',
    `${repoPath}/issues?state=open&per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      signal,
      onPage: (items) => {
        existing = items
          .map(githubObject)
          .find(item =>
            item !== null
            && !('pull_request' in item)
            && githubId(item.number)
            && typeof item.body === 'string'
            && item.body.includes(stateMarker)
            && isTrustedStateAuthor(item, trustOptions),
          ) ?? undefined
        return existing === undefined
      },
    },
  )
  if (listedRes._tag === 'Err')
    return listedRes

  if (existing && githubId(existing.number)) {
    let mergedLabels: string[] | undefined
    if (proposal.labels && proposal.labels.length > 0) {
      const existingLabels: string[] = []
      if (Array.isArray(existing.labels)) {
        for (const rawLabel of existing.labels) {
          if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
            existingLabels.push(rawLabel.trim())
          }
          else {
            const labelObj = githubObject(rawLabel)
            if (typeof labelObj?.name === 'string' && labelObj.name.trim().length > 0)
              existingLabels.push(labelObj.name.trim())
          }
        }
      }
      const seen = new Set(existingLabels.map(l => l.toLowerCase()))
      mergedLabels = [...existingLabels]
      for (const label of proposal.labels) {
        if (!seen.has(label.toLowerCase())) {
          seen.add(label.toLowerCase())
          mergedLabels.push(label)
        }
      }
    }
    const rawExistingBody = typeof existing.body === 'string' ? existing.body : ''
    const updateBody = proposal.preserveBodyWithMarker
      ? decorateBody(
          applyStateBodyMarker(rawExistingBody, proposal.preserveBodyWithMarker) || safeBody,
          [stateMarker, marker],
          options.identity?.disclosure,
        )
      : body
    const updated = await github.request('comment', `${repoPath}/issues/${existing.number}`, {
      method: 'PATCH',
      body: {
        ...(proposal.preserveBodyWithMarker ? {} : { title: safeTitle }),
        body: updateBody,
        ...(proposal.state ? { state: proposal.state } : {}),
        ...(mergedLabels ? { labels: mergedLabels } : {}),
      },
      signal,
    })
    if (updated._tag === 'Err')
      return updated
    const obj = githubObject(updated.value.data)
    const url = typeof obj?.html_url === 'string'
      ? obj.html_url
      : typeof existing.html_url === 'string'
        ? existing.html_url
        : undefined
    return ok({
      type: 'upsert_issue',
      number: existing.number,
      stateKey,
      ...(url ? { url } : {}),
      action: proposal.state === 'closed' ? 'closed' : 'updated',
    })
  }

  if (proposal.state === 'closed') {
    return ok({
      type: 'upsert_issue',
      number: 0,
      stateKey,
      action: 'noop',
    })
  }

  const createBody = proposal.preserveBodyWithMarker
    ? decorateBody(
        applyStateBodyMarker(safeBody, proposal.preserveBodyWithMarker) || safeBody,
        [stateMarker, marker],
        options.identity?.disclosure,
      )
    : body
  const created = await github.request('comment', `${repoPath}/issues`, {
    method: 'POST',
    body: {
      title: safeTitle,
      body: createBody,
      ...(proposal.labels ? { labels: proposal.labels } : {}),
    },
    signal,
  })
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const number = githubId(obj?.number) ? obj.number : 0
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return ok({
    type: 'upsert_issue',
    number,
    stateKey,
    ...(url ? { url } : {}),
    action: 'created',
  })
}

export async function publishTriageIssue(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'triage_issue' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, github } = ctx
  const trustOptions = await ctx.resolveTrustOptions(signal)
  const triageMarker = formatTriageMarker(proposal.issueNumber)
  let effectiveOutcome = proposal.outcome
  if (options.reviewPolicy && effectiveOutcome === 'ready') {
    const hasQuestions = (proposal.questions?.length ?? 0) > 0
    const scored = evaluateIssueScore({
      kind: 'feature',
      worth: proposal.worth ?? 3,
      hasSufficientContext: true,
      confidence: 90,
      ease: proposal.ease ?? 4,
      needsDesignSpec: hasQuestions,
      policy: options.reviewPolicy,
    })
    if (
      scored.route === 'READY_TO_SPEC'
      || hasQuestions
      || (proposal.ease !== undefined && proposal.ease <= options.reviewPolicy.issueSpecMaxEase)
    ) {
      effectiveOutcome = 'needs_spec'
    }
  }
  const rendered = renderIssueTriageComment({
    outcome: effectiveOutcome,
    ...(proposal.duplicateOf !== undefined ? { duplicateOf: proposal.duplicateOf } : {}),
    ...(proposal.worth !== undefined ? { worth: proposal.worth } : {}),
    ...(proposal.ease !== undefined ? { ease: proposal.ease } : {}),
    ...(proposal.summary !== undefined ? { summary: neutralizeGitHubMarkdown(proposal.summary, { mode: 'comment', repository: ctx.options.repository }) } : {}),
    ...(proposal.questions !== undefined ? { questions: proposal.questions.map(q => neutralizeGitHubMarkdown(q, { mode: 'pr-body', repository: ctx.options.repository })) } : {}),
    ...(proposal.plan !== undefined ? { plan: neutralizeGitHubMarkdown(proposal.plan, { mode: 'comment', repository: ctx.options.repository }) } : {}),
    ...(effectiveOutcome === 'ready' && proposal.showImplementCheckbox !== undefined ? { showImplementCheckbox: proposal.showImplementCheckbox } : {}),
    ...(options.runUrl ? { runUrl: options.runUrl } : {}),
    ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
    ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
  })
  const body = `${triageMarker}\n${rendered}`

  let existingTriage: Record<string, unknown> | undefined
  const searchRes = await github.paginate(
    'comment',
    `${repoPath}/issues/${proposal.issueNumber}/comments?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      signal,
      onPage: (items) => {
        existingTriage = items
          .map(githubObject)
          .find(item =>
            item !== null
            && githubId(item.id)
            && typeof item.body === 'string'
            && item.body.trimStart().startsWith(triageMarker)
            && isTrustedBotAuthor(item, trustOptions),
          ) ?? undefined
        return existingTriage === undefined
      },
    },
  )
  if (searchRes._tag === 'Err')
    return searchRes

  let commentId = 0
  let url: string | undefined
  let updated = false
  if (existingTriage && githubId(existingTriage.id)) {
    const patched = await github.request('comment', `${repoPath}/issues/comments/${existingTriage.id}`, {
      method: 'PATCH',
      body: { body },
      signal,
    })
    if (patched._tag === 'Err')
      return patched
    const obj = githubObject(patched.value.data)
    commentId = existingTriage.id
    url = typeof obj?.html_url === 'string'
      ? obj.html_url
      : typeof existingTriage.html_url === 'string'
        ? existingTriage.html_url
        : undefined
    updated = true
  }
  else {
    const created = await github.request('comment', `${repoPath}/issues/${proposal.issueNumber}/comments`, {
      method: 'POST',
      body: { body },
      signal,
    })
    if (created._tag === 'Err')
      return created
    const obj = githubObject(created.value.data)
    commentId = githubId(obj?.id) ? obj.id : 0
    url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  }

  const policyLabels = options.reviewPolicy?.labels
  let labels: string[]
  let staleTriageLabels: string[] = []
  if (policyLabels) {
    const managedLabels = [policyLabels.ready, policyLabels.spec, policyLabels.needsInfo]
    const managedLower = new Set(managedLabels.map(label => label.toLowerCase()))
    const targetLabel = effectiveOutcome === 'ready'
      ? policyLabels.ready
      : effectiveOutcome === 'needs_spec'
        ? policyLabels.spec
        : effectiveOutcome === 'needs_info'
          ? policyLabels.needsInfo
          : undefined
    const preserved = (proposal.labels ?? []).filter(label => !managedLower.has(label.toLowerCase()))
    const combined = targetLabel !== undefined ? [...preserved, targetLabel] : preserved
    const seenLabels = new Set<string>()
    labels = combined.filter((label) => {
      const lower = label.toLowerCase()
      if (seenLabels.has(lower))
        return false
      seenLabels.add(lower)
      return true
    })
    staleTriageLabels = managedLabels.filter((label, idx, arr) =>
      label.toLowerCase() !== targetLabel?.toLowerCase()
      && arr.findIndex(other => other.toLowerCase() === label.toLowerCase()) === idx,
    )
  }
  else {
    labels = proposal.labels && proposal.labels.length > 0 ? [...proposal.labels] : []
  }

  if (labels.length > 0) {
    const labelsRes = await github.request('comment', `${repoPath}/issues/${proposal.issueNumber}/labels`, {
      method: 'POST',
      body: { labels },
      signal,
    })
    if (labelsRes._tag === 'Err')
      return labelsRes
  }
  for (const staleLabel of staleTriageLabels) {
    const delRes = await github.request(
      'comment',
      `${repoPath}/issues/${proposal.issueNumber}/labels/${encodeURIComponent(staleLabel)}`,
      { method: 'DELETE', signal },
    )
    if (delRes._tag === 'Err' && !delRes.error.message.includes('HTTP 404')) {
      // Best-effort stale triage label cleanup must not fail triage comment publication.
    }
  }

  return ok({
    type: 'triage_issue',
    issueNumber: proposal.issueNumber,
    commentId,
    ...(url ? { url } : {}),
    updated,
    labels,
  })
}
