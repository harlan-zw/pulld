import type { JobSpec, TrustTier } from './protocol.ts'

/** How the daemon starts a sentence about a job that none of its programs may run. The Action shows these to a person. */
const START = 'This daemon cannot '
const ENABLE = 'Enable Claude Code, OpenCode or a local model on the daemon.'

/** What to change so that the daemon can choose the program. A model picks its own program, so it counts too. */
export function chooseAnotherProgram({ backend, model }: Pick<JobSpec, 'backend' | 'model'>): string {
  const place = 'in the workflow and in .pulld.yaml.'
  if (!model?.trim())
    return `Set "agent: auto" ${place}`
  return `Remove the model "${model.trim()}"${backend === 'auto' ? '' : ' and set "agent: auto"'} ${place}`
}

/** The sentences for one job. `agentTier` is the trust in the agent, not in the change. */
export function createRefusals(job: JobSpec, agentTier: TrustTier): {
  codex: () => string
  program: (name: string, inOuterSandbox: boolean) => string
  model: (program: string) => string
  all: () => string
} {
  const isReview = job.trigger === 'pr_review' || job.allowedOutputs.includes('post_review')
  const next = chooseAnotherProgram(job)
  const work = agentTier === 'trusted' ? 'trusted jobs' : isReview ? 'reviews' : 'answers'
  return {
    codex: () => `${START}use Codex for ${work}, because Codex always has a shell. ${next} ${ENABLE}`,
    program: (name, inOuterSandbox) => `${START}use ${name} for ${work}${inOuterSandbox ? ' with PULLD_OUTER_SANDBOX=1' : ''}. ${next}`,
    model: program => `${START}use this model for ${work}, because it runs in ${program}. ${next}`,
    all: () => `${START}do ${work} with the programs that are ready. ${ENABLE}`,
  }
}

/** The sentence for a comment on GitHub, when the daemon refused the job. A rerun would not help. */
export function readRefusal(message: string | undefined): string | undefined {
  return message && /^This (?:daemon|Mac) cannot /.test(message) ? message.replace(/[\r\n<>`@|]+/g, ' ').slice(0, 400) : undefined
}
