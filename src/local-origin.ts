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

function readCommit(read: ReadCommand, revision: string): Promise<string | undefined> {
  return read('git', ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])
}

/** True if a fetch setting or Git's log shows that this ref can hold something other than a branch of its remote. */
async function holdsOtherCode(read: ReadCommand, remote: string, ref: string): Promise<boolean> {
  const settings = lines(await read('git', ['config', '--get-regexp', String.raw`^remote\..*\.fetch$`]))
  const log = lines(await read('git', ['reflog', 'show', '--format=%gs', ref]))
  return log.some(entry => /\bpull\/|:\/\/|@\S+:/.test(entry)) || settings.some((line) => {
    const [name, setting = ''] = line.split(' ')
    const [source = '', target = ''] = setting.replace(/^\+/, '').split(':')
    return matchesTarget(target, ref) && (name !== `remote.${remote}.fetch` || !source.startsWith('refs/heads/'))
  })
}

/** True if a log should exist for this ref, but Git keeps none or has removed the entries. A fresh clone has none yet. */
async function lostItsLog(read: ReadCommand, ref: string): Promise<boolean> {
  return await read('git', ['reflog', 'exists', ref]) !== undefined
    ? await read('git', ['reflog', 'show', '--max-count=1', '--format=%H', ref]) === ''
    : await read('git', ['config', '--type=bool', '--get', 'core.logAllRefUpdates']) === 'false'
}

function findMainRemote(remotes: readonly string[]): string | undefined {
  return remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined
}

/** Commits that need no more proof: main branches, the branch that this one follows, and what the person stated. */
async function findTrustedCommits(read: ReadCommand, remotes: readonly string[], ref: string): Promise<string[]> {
  const trusted: Array<string | undefined> = []
  const main = findMainRemote(remotes)
  // GitHub CLI marks the parent of a fork, after the person chose it.
  const parents = lines(await read('git', ['config', '--get-regexp', String.raw`^remote\..*\.gh-resolved$`]))
    .map(line => /^remote\.(.+)\.gh-resolved base$/.exec(line)?.[1])
  for (const remote of remotes.filter(name => name === main || parents.includes(name))) {
    const prefix = `refs/remotes/${remote}/`
    for (const branch of new Set([await read('git', ['symbolic-ref', '--quiet', `${prefix}HEAD`]), `${prefix}main`, `${prefix}master`])) {
      if (branch?.startsWith(prefix) && !await holdsOtherCode(read, remote, branch))
        trusted.push(await readCommit(read, branch))
    }
  }

  const followed = ref.startsWith('refs/heads/')
    ? await read('git', ['rev-parse', '--symbolic-full-name', `${ref.slice('refs/heads/'.length)}@{upstream}`])
    : ref
  // Any name can appear here, so this ref also needs a log.
  if (main && followed?.startsWith(`refs/remotes/${main}/`) && !await holdsOtherCode(read, main, followed) && !await lostItsLog(read, followed))
    trusted.push(await readCommit(read, followed))

  // Anyone can choose the name of a branch or a tag, so accept only a full commit id or a remote branch.
  for (const statement of lines(await read('git', ['config', '--get-all', 'pulldemon.mine'])))
    trusted.push(await readCommit(read, /^[0-9a-f]{40,64}$/.test(statement) ? statement : `refs/remotes/${statement}`))
  return trusted.filter(sha => sha !== undefined)
}

/**
 * Looks for a commit that may be someone else's code. A commit is known when it is on the main branch
 * of the main remote, or on the remote branch that this one follows, or when Git's own log shows that
 * it was made on this machine. Any doubt, such as a missing log, counts as unknown. Git writes these
 * logs here, so a repository cannot forge them.
 */
export async function findUnknownCommit(read: ReadCommand, headSpec: string): Promise<UnknownCommit | undefined> {
  const tip = await readCommit(read, headSpec)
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
      // A rebase copies the commits of the step before it, so its new base needs proof. A commit that a
      // person picks by hand during a rebase leaves no trace here. It counts as theirs.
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
  const main = findMainRemote(lines(remotes))
  const foundOn = lines(await read('git', ['for-each-ref', '--format=%(refname:lstrip=2)', `--contains=${sha}`, 'refs/remotes/*/main', 'refs/remotes/*/master']))
    .find(name => !main || !name.startsWith(`${main}/`))
  return { sha, tip, ...(foundOn ? { foundOn } : {}) }
}
