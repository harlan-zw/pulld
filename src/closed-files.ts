import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * All jobs in an outer sandbox share one home folder and one temporary folder. This closes all files for one program,
 * except the ones that it needs. It uses Landlock, a part of Linux, through the system tool `setpriv`.
 * A program in here also cannot open the environment or the files of a process outside. It can still see command lines.
 */

/** What a program may open besides the system. A folder includes everything in it. */
export interface OpenFiles {
  read?: readonly string[]
  /** Read and start. */
  run?: readonly string[]
  write?: readonly string[]
  /** Read, start and write. Only for a program with a shell. */
  work?: readonly string[]
}

const SYSTEM_PROGRAMS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/nix/store']
/**
 * Under `/proc`, a program in here can open only its own files.
 * The name server file and the certificates can be links to a folder outside `/etc`.
 */
const SYSTEM_FILES = ['/etc', '/etc/resolv.conf', '/var/lib/ca-certificates', '/proc', '/sys', '/run/systemd/resolve']
const DEVICES = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty']

const WRITE_ACCESS = 'write-file,truncate,refer,make-reg,make-dir,make-sym,make-sock,make-fifo,remove-file,remove-dir'
const FOLDER_ACCESS = {
  read: 'read-file,read-dir',
  run: 'read-file,read-dir,execute',
  write: `read-file,read-dir,${WRITE_ACCESS}`,
  work: `read-file,read-dir,execute,${WRITE_ACCESS}`,
} as const
const FILE_ACCESS = { read: 'read-file', run: 'read-file,execute', write: 'read-file,write-file,truncate', work: 'read-file,execute,write-file,truncate' } as const

function allow(kind: keyof typeof FOLDER_ACCESS, paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try {
      // The rule belongs to the file itself, so follow the links first.
      return ['--landlock-rule', `path-beneath:${(statSync(path).isDirectory() ? FOLDER_ACCESS : FILE_ACCESS)[kind]}:${realpathSync(path)}`]
    }
    catch {
      // A file that is gone or belongs to somebody else stays closed. The program says what it misses.
      return []
    }
  })
}

export function closeFiles({ read = [], run = [], write = [], work = [] }: OpenFiles, command: string, args: readonly string[]): { command: string, args: string[] } {
  return {
    command: 'setpriv',
    args: [
      ...['--no-new-privs', '--landlock-access', 'fs'],
      ...allow('run', [...SYSTEM_PROGRAMS, ...run]),
      ...allow('read', [...SYSTEM_FILES, ...read]),
      ...allow('write', [...DEVICES, ...write]),
      ...allow('work', work),
      command,
      ...args,
    ],
  }
}

export function describeClosedFiles(closesFiles: boolean): string {
  return closesFiles
    ? 'In a review, the agent program can open only the project and its own files.'
    : 'In a review, the agent program can also open other files here. To close them, Pulldemon needs util-linux 2.40 or later, and a Linux kernel with Landlock.'
}

/** Proves on this machine that a closed file stays closed, and that an open one does not. */
export function canCloseFiles(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'linux')
    return false
  const folder = mkdtempSync(join(tmpdir(), 'pulld-closed-'))
  const file = join(folder, 'file')
  const reads = (open: OpenFiles): boolean => {
    const { command, args } = closeFiles(open, 'cat', [file])
    try {
      return execFileSync(command, args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 5000 }) === 'open'
    }
    catch {
      return false
    }
  }
  try {
    writeFileSync(file, 'open')
    return reads({ read: [file] }) && !reads({})
  }
  finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
