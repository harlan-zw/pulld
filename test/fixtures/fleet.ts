import { renderCanonicalReviewComment } from '../../src/review-format.ts'

export const headSha = 'a'.repeat(40)
const baseSha = 'c'.repeat(40)

export function fleetRevision(repo: string, ref = 'main') {
  return {
    head: { sha: headSha, repo: { full_name: repo } },
    base: { ref, sha: baseSha },
    merge_commit_sha: headSha,
  }
}

export function fleetOverview(prNumber: number, value: number, baseRef = 'main', delicate = false) {
  return renderCanonicalReviewComment({
    prNumber,
    value,
    headSha,
    reviewedBaseSha: baseSha,
    baseRef,
    findings: [],
    ...(delicate ? { riskFlag: { kind: 'delicate' as const, label: 'Needs human review' } } : {}),
  })
}
