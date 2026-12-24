import type { OpenThread } from './core/follow.ts'
import { collect } from '../plugins/pulldemon/skills/left/pr.mjs'

export interface PullThreads {
  /** Who opened the pull request. */
  author: string
  threads: OpenThread[]
}

/** Reads what everybody said on the code of a pull request, with the same script as `/pulldemon:left`. It only reads. */
export async function collectPullThreads(url: string): Promise<PullThreads> {
  const { pull, threads } = await collect(url)
  return { author: pull.author, threads }
}
