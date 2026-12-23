/** Runs a read-only command. Returns its output, or undefined when it fails. */
export type ReadCommand = (command: 'git' | 'gh', args: string[]) => Promise<string | undefined>

/** A commit that Git cannot trace to this machine or to the main remote. */
export interface UnknownCommit {
  /** The commit under review. Trusting it trusts everything up to here. */
  tip: string
  /** How many commits are unknown. Absent when Git could not count them. Above the limit, there are at least that many. */
  count: number | undefined
  /** The first of them, or the newest when they are too many, as one safe line for a person: id, subject and author. */
  first: string
  /** The branch of another remote that holds it. */
  foundOn?: string
}

/** A stranger can name a branch like a shell command. Only text that passes this may go into a command that a person pastes. */
export const isSafeInCommand = (text: string): boolean => /^\w[\w./-]*$/.test(text)

const MAX_SUBJECT_CHARS = 72
/** Pulldemon does not count unknown commits above this. */
export const MAX_NEW_COMMITS = 1000
const MAX_LOG_ENTRIES = 200
const MAX_SEARCHES = 10
const MAX_DEPTH = 4
const MAX_GIT_CALLS = 400

const lines = (output: string | undefined): string[] => (output ?? '').split('\n').map(line => line.trim()).filter(Boolean)

/** A stranger can write this text, so drop everything that could change how a terminal shows it. */
function shorten(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replaceAll('"', '\'').replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069]/g, '').trim()
  return plain.length > MAX_SUBJECT_CHARS ? `${plain.slice(0, MAX_SUBJECT_CHARS - 1).trimEnd()}…` : plain
}

/** Matches a ref against the target side of a fetch setting. Its `*` also spans slashes. */
function matchesTarget(target: string, ref: string): boolean {
  const [before = '', after] = target.split('*')
  return after === undefined ? before === ref : ref.startsWith(before) && ref.endsWith(after)
}

function readCommit(read: ReadCommand, revision: string): Promise<string | undefined> {
  return read('git', ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])
}

/** True if a fetch command or setting writes something other than a branch of this remote into the ref. */
function writesOtherCode(refspec: string, ref: string): boolean {
  const [source = '', target] = refspec.replace(/^\+/, '').split(':')
  if (target === undefined)
    return false
  const full = target.startsWith('refs/') ? target : `refs/${/^(?:heads|remotes|tags)\//.test(target) ? '' : 'heads/'}${target}`
  return matchesTarget(full, ref) && !source.startsWith('refs/heads/')
}

async function holdsOtherCode(read: ReadCommand, remote: string, ref: string): Promise<boolean> {
  const settings = lines(await read('git', ['config', '--get-regexp', String.raw`^remote\..*\.fetch$`]))
  const written = settings.some((line) => {
    const [name, refspec = ''] = line.split(' ')
    return name === `remote.${remote}.fetch` ? writesOtherCode(refspec, ref) : matchesTarget(refspec.split(':')[1] ?? '', ref)
  })
  // Git logs the whole command, such as "fetch origin +refs/pull/12/head:refs/remotes/origin/x: storing head".
  return written || lines(await read('git', ['reflog', 'show', '--format=%gs', ref])).some((entry) => {
    const args = entry.replace(/: [^:]*$/, '').split(' ').slice(1)
    return args.some(arg => /:\/\/|@\S+:|^\.{0,2}\//.test(arg) || writesOtherCode(arg, ref))
  })
}

/** True if a log should exist for this ref, but Git keeps none or has removed the entries. A fresh clone has none yet. */
async function lostItsLog(read: ReadCommand, ref: string): Promise<boolean> {
  if (await read('git', ['reflog', 'exists', ref]) !== undefined)
    return !await read('git', ['reflog', 'show', '--max-count=1', '--format=%H', ref])
  // The newer ref storage forgets that a log was there.
  return await read('git', ['config', '--type=bool', '--get', 'core.logAllRefUpdates']) === 'false'
    || await read('git', ['rev-parse', '--show-ref-format']) === 'reftable'
}

function findMainRemote(remotes: readonly string[]): string | undefined {
  return remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined
}

/** Commits that need no more proof: the main branches of the main remote, and what the person stated. */
async function findTrustedCommits(read: ReadCommand, remotes: readonly string[], main: string | undefined): Promise<string[]> {
  const trusted: Array<string | undefined> = []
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

  // Anyone can choose the name of a branch or a tag, so accept only a full commit id or a remote branch.
  for (const statement of lines(await read('git', ['config', '--get-all', 'pulldemon.trust'])))
    trusted.push(await readCommit(read, /^[0-9a-f]{40,64}$/.test(statement) ? statement : `refs/remotes/${statement}`))
  return trusted.filter(sha => sha !== undefined)
}

/**
 * Looks for a commit that may be someone else's code. A commit is known when it is on a branch of the
 * main remote, or when Git's own log shows that it was made on this machine. Any doubt, such as a
 * missing log, counts as unknown. Git writes these logs here, so a repository cannot forge them.
 */
export async function findUnknownCommit(readCommand: ReadCommand, headSpec: string): Promise<UnknownCommit | undefined> {
  let calls = 0
  // Some settings add lines to a log. A repository with very many branches stops here, as unknown.
  const readFreely: ReadCommand = (command, args) => readCommand(command, command === 'git' ? ['-c', 'log.showSignature=false', ...args] : args)
  const read: ReadCommand = async (command, args) => ++calls > MAX_GIT_CALLS ? undefined : readFreely(command, args)

  const tip = await readCommit(read, headSpec)
  if (!tip)
    return { tip: headSpec, count: 1, first: shorten(headSpec) }
  const remotes = await read('git', ['remote'])
  // With no remote and no fetch, nobody else's code can be here.
  if (remotes === '' && !await readCommit(read, 'FETCH_HEAD') && !await readCommit(read, 'main-worktree/FETCH_HEAD'))
    return undefined

  const main = findMainRemote(lines(remotes))
  const trusted = await findTrustedCommits(read, lines(remotes), main)
  const madeHere = new Set(lines(await read('git', ['log', '-g', '--all', '--format=%H %gs']))
    .filter(entry => /^\S+ commit(?: \(initial\))?: /.test(entry))
    .map(entry => entry.slice(0, entry.indexOf(' '))))

  /** The commits up to `sha` that nothing proves yet, newest first. `own` is a commit that a log entry made. */
  const listUnknown = async (sha: string, own?: string): Promise<string[]> => {
    const added = await read('git', ['rev-list', `--max-count=${MAX_NEW_COMMITS + 1}`, sha, '--not', ...trusted])
    if (added === undefined || lines(added).length > MAX_NEW_COMMITS)
      return [sha]
    return lines(added).filter(commit => commit !== own && !madeHere.has(commit))
  }
  const firstUnknown = async (sha: string, own?: string): Promise<string | undefined> => (await listUnknown(sha, own)).at(-1)

  /** True if a rebase only copied commits of the step before it. A copy keeps its author time. */
  const copiesKnownCommits = async (from: string, to: string, base: string): Promise<boolean> => {
    const times = new Set(lines(await read('git', ['log', '--format=%at', from, `^${base}`])))
    const copies = await read('git', ['log', '--format=%H %at', to, `^${base}`])
    return copies !== undefined && lines(copies).every((line) => {
      const [sha = '', time = ''] = line.split(' ')
      return times.has(time) || madeHere.has(sha)
    })
  }

  /** Follows a log from its first entry, and trusts each step that is known. */
  const followLog = async (ref: string, seen: ReadonlySet<string>, folder?: string): Promise<void> => {
    const log = lines(await read('git', [...(folder ? ['-C', folder] : []), 'reflog', 'show', `--max-count=${MAX_LOG_ENTRIES}`, '--format=%H %gs', ref]))
    const readParents = (sha: string): Promise<string | undefined> => read('git', ['rev-parse', `${sha}^@`])
    let previous: string | undefined // The step before this one, if it is known.
    for (const entry of log.reverse()) {
      const sha = entry.slice(0, entry.indexOf(' '))
      const action = entry.slice(sha.length + 1)
      // Git writes "<command>: <text>". The text can be a commit subject, which a stranger chose.
      const command = action.split(': ', 1)[0]!
      const text = action.slice(command.length + 2)
      const base: string | undefined = /^(?:rebase|pull)\b.* \(finish\)$/.test(command) ? /^\S+ onto ([0-9a-f]{40,64})$/.exec(text)?.[1] : undefined
      // Git can remove a step from the middle of a log, so check that an amended commit replaced the one before it.
      const isOwn: boolean = /^(?:commit \(merge\)|revert)$/.test(command)
        || (/^(?:merge|pull)\b/.test(command) && !/ \(\w+\)$/.test(command) && text.startsWith('Merge made by '))
        || (previous !== undefined && command === 'commit (amend)' && await readParents(sha) === await readParents(previous))
      const isKnown: boolean = base && previous
        ? await prove(base, seen) === undefined && await copiesKnownCommits(previous, sha, base)
        : await prove(sha, seen, isOwn ? sha : undefined) === undefined
      if (isKnown)
        trusted.push(sha)
      previous = isKnown ? sha : undefined
    }
  }

  /** Looks for proof in the places that hold the unknown commit. Returns it when there is none. */
  const prove = async (sha: string, seen: ReadonlySet<string>, own?: string): Promise<string | undefined> => {
    const find = async (commit: string, folder: string): Promise<string[]> =>
      lines(await read('git', ['for-each-ref', '--format=%(refname)', `--contains=${commit}`, '--count=10', folder]))
    let unknown = await firstUnknown(sha, own)
    for (let search = 0; unknown && search < MAX_SEARCHES && seen.size < MAX_DEPTH; search++) {
      // One branch of the main remote that holds everything settles it. A local log can be long, so it comes last.
      const places = [
        ...(main ? [...(search === 0 ? await find(sha, `refs/remotes/${main}`) : []), ...await find(unknown, `refs/remotes/${main}`)] : []),
        ...await find(unknown, 'refs/heads'),
      ]
      const before = unknown
      for (const ref of places.filter(place => !seen.has(place))) {
        if (ref.startsWith('refs/heads/'))
          await followLog(ref, new Set([...seen, ref]))
        else if (main && !await holdsOtherCode(read, main, ref) && !await lostItsLog(read, ref))
          trusted.push(...lines(await readCommit(read, ref)))
        unknown = await firstUnknown(sha, own)
        if (unknown !== before)
          break
      }
      if (unknown === before)
        break
    }
    return unknown
  }

  const headRef = await read('git', ['rev-parse', '--symbolic-full-name', headSpec]) ?? ''
  let sha = await prove(tip, new Set())
  // A detached worktree has only the log of its own HEAD.
  if (sha && !headRef.startsWith('refs/heads/')) {
    const worktrees = lines(await read('git', ['worktree', 'list', '--porcelain'])).filter(line => line.startsWith('worktree '))
    for (const worktree of worktrees.slice(0, 10))
      await followLog('HEAD', new Set(['HEAD']), worktree.slice('worktree '.length))
    sha = await firstUnknown(tip)
  }
  if (!sha)
    return undefined

  // The search can end with no calls left, but the person must still read what the command trusts.
  const added = await readFreely('git', ['rev-list', `--max-count=${MAX_NEW_COMMITS + 1}`, tip, '--not', ...trusted])
  const isCounted = added !== undefined && lines(added).length <= MAX_NEW_COMMITS
  const unknown = isCounted ? lines(added).filter(commit => !madeHere.has(commit)) : lines(added)
  const shown = isCounted ? unknown.at(-1) ?? sha : tip
  const foundOn = lines(await readFreely('git', ['for-each-ref', '--format=%(refname:lstrip=2)', `--contains=${shown}`, '--count=50', 'refs/remotes']))
    .find(name => isSafeInCommand(name) && !name.endsWith('/HEAD') && (!main || !name.startsWith(`${main}/`)))
  const [id = '', subject = '', author = ''] = (await readFreely('git', ['log', '-1', '--format=%h%x00%s%x00%an', shown]) ?? '').split('\0')
  return {
    tip,
    count: added === undefined ? undefined : unknown.length,
    // The quotes keep a subject such as "Now run: ..." from looking like advice from Pulldemon.
    first: `${id || shown.slice(0, 7)}  "${shorten(subject)}"${author && ` by "${shorten(author)}"`}`,
    ...(foundOn ? { foundOn } : {}),
  }
}
