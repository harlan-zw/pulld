import type { JobSpec, TrustTier } from './protocol.ts'

/** How the daemon starts a sentence about a job that none of its programs may run. The Action shows these to a person. */
const START = 'This daemon cannot '
const ENABLE = 'Enable Claude Code, OpenCode or a local model on the daemon.'

/** The sentences for one job. `agentTier` is the trust in the agent, not in the change. */
export function createRefusals(job: JobSpec, agentTier: TrustTier): {
  codex: () => string
  program: (name: string, inOuterSandbox: boolean) => string
  model: (model: string, program: string) => string
  all: () => string
} {
  const isReview = job.trigger === 'pr_review' || job.allowedOutputs.includes('post_review')
  const work = agentTier === 'trusted' ? 'trusted jobs' : isReview ? 'reviews' : 'answers'
  return {
    codex: () => `${START}use Codex for ${work}, because Codex always has a shell. Set "agent: auto" in the workflow. ${ENABLE}`,
    program: (name, inOuterSandbox) => `${START}use ${name} for ${work}${inOuterSandbox ? ' with PULLD_OUTER_SANDBOX=1' : ''}. Set "agent: auto" in the workflow.`,
    model: (model, program) => `${START}use the model "${model}" for ${work}, because it runs in ${program}. Remove the model from the workflow, or name one of another program.`,
    all: () => `${START}do ${work} with the programs that are ready. ${ENABLE}`,
  }
}

/** The sentence for a comment on GitHub, when the daemon refused the job. A rerun would not help. */
export function readRefusal(message: string | undefined): string | undefined {
  return message && /^This (?:daemon|Mac) cannot /.test(message) ? message.replace(/[\r\n<>`@|]+/g, ' ').slice(0, 400) : undefined
}
