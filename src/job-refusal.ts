import type { JobSpec, TrustTier } from './protocol.ts'
import { openCodeModelRemedy } from './model-tier.ts'
import { VALID_CONCRETE_BACKENDS } from './protocol.ts'
import { UNKNOWN_ORIGIN } from './trust.ts'

/*
 * The sentences for a job that no program of the daemon may run. Each one names the next step.
 * The Action shows them in a public comment, so it accepts only a sentence that this file knows for the same job.
 */

export const SEATBELT_SHELL_REASON = 'macOS lets an agent with a shell read secrets from your other programs.'
const ENABLE = 'Enable Claude Code, OpenCode or a local model on the daemon.'

type Job = Pick<JobSpec, 'trigger' | 'trustTier' | 'allowedOutputs' | 'backend' | 'model'>

/** What to change so that the daemon can choose the program. A model picks its own program, so it counts too. */
export function chooseAnotherProgram({ backend, model }: Pick<JobSpec, 'backend' | 'model'>): string {
  const place = 'in the workflow and in .pulld.yaml.'
  if (!model?.trim())
    return `Set "agent: auto" ${place}`
  return `Remove the model "${model.trim()}"${backend === 'auto' ? '' : ' and set "agent: auto"'} ${place}`
}

/** The driver starts no OpenCode without a usable model. The model can also come from the settings of the daemon. */
export function refuseOpenCode(model: string | undefined, seesOwnSettings = false): string | undefined {
  const remedy = openCodeModelRemedy(model, seesOwnSettings)
  return remedy && `OpenCode was not started${model?.trim() ? '' : ', because this job does not use your OpenCode settings and names no model'}. ${remedy}`
}

/** `agentTier` is the trust in the agent, not in the change. */
export function createRefusals(job: Job, agentTier: TrustTier): {
  codex: () => string
  program: (name: string, inOuterSandbox: boolean) => string
  model: (program: string) => string
  all: () => string
  noLogin: () => string
  mac: (onlyClaude: boolean) => string
} {
  const isReview = job.trigger === 'pr_review' || job.allowedOutputs.includes('post_review')
  const next = chooseAnotherProgram(job)
  const work = agentTier === 'trusted' ? 'trusted jobs' : isReview ? 'reviews' : 'answers'
  return {
    codex: () => `This daemon cannot use Codex for ${work}, because Codex always has a shell. ${next} ${ENABLE}`,
    program: (name, inOuterSandbox) => `This daemon cannot use ${name} for ${work}${inOuterSandbox ? ' with PULLD_OUTER_SANDBOX=1' : ''}. ${next}`,
    model: program => `This daemon cannot use this model for ${work}, because it runs in ${program}. ${next}`,
    all: () => `This daemon cannot do ${work} with the programs that are ready. ${ENABLE}`,
    noLogin: () => `This job has a shell, so it gets no Claude login. ${job.backend === 'auto' && !job.model?.trim() ? '' : `${next} `}Use Codex or OpenCode with an API key, or a local model.`,
    mac: (onlyClaude) => {
      // A Docker sandbox has no Claude login either, and no program with a shell may do a review.
      const [reason, step] = agentTier === 'untrusted'
        ? [onlyClaude ? 'this service cannot use a Claude login in the macOS sandbox.' : SEATBELT_SHELL_REASON, 'Use OpenCode with an API key, or a local model.']
        : [SEATBELT_SHELL_REASON, `Use a local model${onlyClaude ? '' : ', or run the daemon with --sandbox docker'}.`]
      return `This Mac cannot run this ${job.trustTier} job, because ${reason} ${step}`
    },
  }
}

function listRefusals(job: Job): string[] {
  return (['trusted', 'untrusted'] as const).flatMap((agentTier) => {
    const refusals = createRefusals(job, agentTier)
    return [
      refusals.codex(),
      refusals.all(),
      refusals.noLogin(),
      ...[true, false].flatMap(flag => [refusals.program(job.backend, flag), refusals.mac(flag)]),
      ...[...VALID_CONCRETE_BACKENDS].map(refusals.model),
    ]
  })
}

/**
 * The sentence for a comment on GitHub, when the daemon refused this job. A rerun would not help.
 * An agent can write a text that only looks like one, so anything else than a whole sentence of ours is out.
 */
export function readRefusal(message: string | undefined, job: Job): string | undefined {
  if (!message)
    return undefined
  // The daemon names the model of its own settings here, so take the name out of the text first.
  const model = /^OpenCode was not started\. Name the provider of the OpenCode model "([a-z\d][\w.:-]{0,80})" too,/i.exec(message)?.[1]
  const isOurs = [...listRefusals(job), ...Object.values(UNKNOWN_ORIGIN)].includes(message) || message === refuseOpenCode(undefined) || (model !== undefined && !/^www\./i.test(model) && message === refuseOpenCode(model))
  return isOurs ? plainSentence(message) : undefined
}

/** A sentence can name a model or a login from the workflow or the repository. A comment must not turn it into a link. */
export function plainSentence(message: string): string {
  return message.replace(/[\r\n<>`@|()]+|\[(?!bot\])|(?<!\[bot)\]/g, ' ').replace(/https?:\/\/|www\./gi, '')
}
