/** Runs a read-only command. Returns its output, or undefined when it fails. */
export type ReadCommand = (command: 'git' | 'gh', args: string[]) => Promise<string | undefined>

/** A commit that Git cannot trace to this machine or to the main remote. */
export interface UnknownCommit {
  sha: string
  /** The commit under review. A person can state that everything up to here is theirs. */
  tip: string
  /** Another remote's main branch that holds the commit. */
  foundOn?: string
}

const MAX_NEW_COMMITS = 1000
const MAX_LOG_ENTRIES = 200
const MAX_BRANCH_HOPS = 3

const lines = (output: string | undefined): string[] => (output ?? '').split('\n').map(line => line.trim()).filter(Boolean)

/** Matches a ref against the target side of a fetch setting. Its `*` also spans slashes. */
function matchesTarget(target: string, ref: string): boolean {
  const [before = '', after] = target.split('*')
  return after === undefined ? before === ref : ref.startsWith(before) && ref.endsWith(after)
}

/** True only if this ref copies a branch of the main remote, and never a pull request or another repository. */
async function copiesRemoteBranch(read: ReadCommand, remote: string, ref: string): Promise<boolean> {
  const settings = lines(await read('git', ['config', '--get-regexp', String.raw`^remote\..*\.fetch$`]))
  const holdsOther = settings.some((line) => {
    const [name, setting = ''] = line.split(' ')
    const [source = '', target = ''] = setting.replace(/^\+/, '').split(':')
    return matchesTarget(target, ref) && (name !== `remote.${remote}.fetch` || !source.startsWith('refs/heads/'))
  })
  if (holdsOther)
    return false
  // A fresh clone has no log for this ref. That is normal, unless Git keeps no logs at all.
  if (await read('git', ['reflog', 'exists', ref]) === undefined)
    return await read('git', ['config', '--type=bool', '--get', 'core.logAllRefUpdates']) !== 'false'
  const log = lines(await read('git', ['reflog', 'show', '--format=%gs', ref]))
  return log.length > 0 && !log.some(entry => /\bpull\/|:\/\/|@\S+:/.test(entry))
}

/** Commits that need no more proof: branches on the main remote, and what the person stated is theirs. */
async function findTrustedCommits(read: ReadCommand, remotes: readonly string[], ref: string): Promise<string[]> {
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined
  const trusted: string[] = []
  if (remote) {
    const prefix = `refs/remotes/${remote}/`
    const upstream = ref.startsWith('refs/heads/')
      ? await read('git', ['rev-parse', '--symbolic-full-name', `${ref.slice('refs/heads/'.length)}@{upstream}`])
      : ref
    const candidates = new Set([await read('git', ['symbolic-ref', '--quiet', `${prefix}HEAD`]), `${prefix}main`, `${prefix}master`, upstream])
    for (const candidate of candidates) {
      if (!candidate?.startsWith(prefix))
        continue
      const sha = await read('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
      if (sha && await copiesRemoteBranch(read, remote, candidate))
        trusted.push(sha)
    }
  }
  for (const statement of lines(await read('git', ['config', '--get-all', 'pulldemon.mine']))) {
    const sha = await read('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${statement}^{commit}`])
    if (sha)
      trusted.push(sha)
  }
  return trusted
}

/**
 * Looks for a commit that may be someone else's code. A commit is known when the main remote has it as
 * a branch, or when Git's own log shows that it was made on this machine. Any doubt, such as a missing
 * log, counts as unknown. Git writes these logs here, so a repository cannot forge them.
 */
export async function findUnknownCommit(read: ReadCommand, headSpec: string): Promise<UnknownCommit | undefined> {
  const tip = await read('git', ['rev-parse', '--verify', '--quiet', `${headSpec}^{commit}`])
  if (!tip)
    return { sha: headSpec, tip: headSpec }
  const remotes = await read('git', ['remote'])
  // With no remote and no fetch, nobody else's code can be here.
  if (remotes === '' && !await read('git', ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD']) && !await read('git', ['rev-parse', '--verify', '--quiet', 'main-worktree/FETCH_HEAD']))
    return undefined

  const headRef = await read('git', ['rev-parse', '--symbolic-full-name', headSpec]) ?? ''
  const trusted = await findTrustedCommits(read, lines(remotes), headRef)
  const madeHere = new Set(lines(await read('git', ['log', '-g', '--all', '--format=%H %gs']))
    .filter(entry => /^\S+ commit(?: \(initial\))?: /.test(entry))
    .map(entry => entry.slice(0, entry.indexOf(' '))))

  /** The oldest commit up to `sha` that nothing proves yet. `own` is a commit that this log entry made. */
  const firstUnknown = async (sha: string, own?: string): Promise<string | undefined> => {
    const added = await read('git', ['rev-list', `--max-count=${MAX_NEW_COMMITS + 1}`, sha, '--not', ...trusted])
    const unknown = added === undefined ? [sha] : lines(added).filter(commit => commit !== own && !madeHere.has(commit))
    return lines(added).length > MAX_NEW_COMMITS ? sha : unknown.at(-1)
  }

  /** Follows one branch from its first log entry. Each step must start and end with known commits. */
  const traceBranch = async (ref: string, target: string, seen: ReadonlySet<string>): Promise<string | undefined> => {
    const log = lines(await read('git', ['reflog', 'show', `--max-count=${MAX_LOG_ENTRIES + 1}`, '--format=%H %gs', ref])).reverse()
    if (log.length > MAX_LOG_ENTRIES || log.at(-1)?.split(' ')[0] !== target)
      return target
    for (const [index, entry] of log.entries()) {
      const sha = entry.slice(0, entry.indexOf(' '))
      const action = entry.slice(sha.length + 1)
      // A rebase copies commits that the earlier steps already proved. Only its new base needs proof.
      const base = index > 0 ? /^(?:rebase|pull)\b.*\(finish\): .* onto ([0-9a-f]{40,64})$/.exec(action)?.[1] : undefined
      const isOwn = index > 0 && /^(?:commit(?: \((?:amend|merge)\))?|revert): |^(?:merge|pull) .*: Merge made by /.test(action)
      const findNext = () => firstUnknown(base ?? sha, isOwn ? sha : undefined)
      let unknown = await findNext()
      for (let hop = 0; unknown && hop < MAX_BRANCH_HOPS && await traceOtherBranches(unknown, seen); hop++)
        unknown = await findNext()
      if (unknown)
        return unknown
      trusted.push(sha)
    }
    return undefined
  }

  /** Your stacked and merged branches have logs of their own. A branch that proves itself joins the trusted commits. */
  const traceOtherBranches = async (sha: string, seen: ReadonlySet<string>): Promise<boolean> => {
    if (seen.size > MAX_BRANCH_HOPS)
      return false
    const branches = lines(await read('git', ['for-each-ref', '--format=%(refname) %(objectname)', `--contains=${sha}`, '--count=10', 'refs/heads']))
    for (const branch of branches) {
      const [ref = '', target = ''] = branch.split(' ')
      if (!seen.has(ref) && await traceBranch(ref, target, new Set([...seen, ref])) === undefined)
        return true
    }
    return false
  }

  const unknown = await firstUnknown(tip)
  if (!unknown)
    return undefined
  const sha = headRef.startsWith('refs/heads/') ? await traceBranch(headRef, tip, new Set([headRef])) : unknown
  if (!sha)
    return undefined
  const [foundOn] = lines(await read('git', ['for-each-ref', '--format=%(refname:short)', `--contains=${sha}`, 'refs/remotes/*/main', 'refs/remotes/*/master']))
  return { sha, tip, ...(foundOn ? { foundOn } : {}) }
}
