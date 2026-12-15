import type { Env } from './index.ts'
import type { PublicRevisionProof } from './webhook.ts'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { DEFAULT_GITHUB_API_URL, isGitHubOAuthLoginEnabled, publicGitHubReads } from './oauth.ts'
import { requestQuota } from './quota.ts'
import { verifyLivePullRequestHeadPublic, verifyMergeCommitSecondParentPublic } from './webhook.ts'

export { BridgeRelay, default } from './index.ts'

type Revision = {
  githubOwnerId: string
  repo: string
  expectedHeadSha: string
} & ({ mergeCommitSha: string } | { prNumber: number, requireOpen: boolean })

/** Service binding only. Callers receive a proof, never GitHub credentials or data. */
export class GitHubVerifier extends WorkerEntrypoint<Env> {
  async verify(input: Revision): Promise<PublicRevisionProof> {
    const { githubOwnerId, repo, expectedHeadSha } = input
    if (!/^\d{1,20}$/.test(githubOwnerId) || !isGitHubOAuthLoginEnabled(this.env))
      return { _tag: 'Retry', retryAfterSec: 60 }
    const reads = publicGitHubReads(this.env, client =>
      requestQuota(this.env, `github-quota:${client}`, { githubOwnerId }), 'authenticated')
    if (reads.apiUrl !== DEFAULT_GITHUB_API_URL)
      return { _tag: 'Retry', retryAfterSec: 60 }

    const options = { ...reads, repo, expectedHeadSha }
    if (!('mergeCommitSha' in input) && (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0))
      return { _tag: 'Verified', matches: false }
    const proof = 'mergeCommitSha' in input
      ? await verifyMergeCommitSecondParentPublic({ ...options, mergeCommitSha: input.mergeCommitSha })
      : await verifyLivePullRequestHeadPublic({ ...options, prNumber: input.prNumber, requireOpen: input.requireOpen })
    // Only a missing public record can qualify for the private repository exemption.
    return proof._tag === 'Unaccessible' && !proof.notFound ? { _tag: 'Retry', retryAfterSec: 5 } : proof
  }
}
