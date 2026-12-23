import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { BWRAP_PROBE_ARGS, findProgram } from './sandbox.ts'

/** Why the sandbox cannot start, and the way out. Pulldemon never runs these commands itself. */
export interface SandboxProblem {
  detail: string
  /** What to copy, as it is. Absent when no command helps. */
  command?: string
  /** What the command does, or the way out without one. */
  note?: string
}

/** What this check asks the machine. */
export interface LinuxSystem {
  find: (program: string, path: string | undefined) => string | undefined
  /** The text of a file, or undefined when there is no such file. */
  read: (file: string) => string | undefined
  /** Starts a program. Returns what it says when it fails, or undefined when it works. */
  run: (program: string, args: readonly string[]) => string | undefined
}

// A new WSL or server has no package lists yet. A broken list of another program must not stop the install.
const INSTALL_WITH_APT = 'sudo apt update; sudo apt install bubblewrap'
const INSTALL_BUBBLEWRAP = [
  ['apt-get', INSTALL_WITH_APT],
  ['dnf', 'sudo dnf install bubblewrap'],
  ['pacman', 'sudo pacman -S bubblewrap'],
  ['zypper', 'sudo zypper install bubblewrap'],
  ['apk', 'sudo apk add bubblewrap'],
] as const

const CONTAINER_MARKS = ['/.dockerenv', '/run/.containerenv', '/run/systemd/container', '/.flatpak-info']
/** systemd also calls WSL 2 a container, but the sandbox works there. */
const isContainer = (system: LinuxSystem): boolean => CONTAINER_MARKS.some(file => ![undefined, 'wsl'].includes(system.read(file)))

// Ubuntu 24.04 has this rule in a package that few people install. Ubuntu 26.04 turns it on, under the first name.
const UBUNTU_RULE = '/usr/share/apparmor/extra-profiles/bwrap-userns-restrict'
const RULE = '/etc/apparmor.d/bwrap'
const RULES = ['/etc/apparmor.d/bwrap-userns-restrict', RULE]

const SANDBOX = 'Bubblewrap, the sandbox for reviews, is installed, but'

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  }
  catch {
    // Most machines have only some of these files. A missing one blocks nothing.
    return undefined
  }
}

function runProgram(program: string, args: readonly string[]): string | undefined {
  const { status, stderr, error } = spawnSync(program, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 2000 })
  return status === 0 ? undefined : stderr?.trim() || error?.message || 'nothing'
}

const THIS_SYSTEM: LinuxSystem = { find: findProgram, read: readText, run: runProgram }

const readSetting = (system: LinuxSystem, name: string): string | undefined => system.read(`/proc/sys/${name}`)

/** Ubuntu lets Bubblewrap start a sandbox, but nothing inside that sandbox can start another one. */
export function blocksNestedSandbox(system = THIS_SYSTEM): boolean {
  return readSetting(system, 'kernel/apparmor_restrict_unprivileged_userns') === '1'
}

function explainAppArmor(program: string, system: LinuxSystem): SandboxProblem {
  // The rule names one path, so it cannot help a copy somewhere else.
  if (!['/usr/bin/bwrap', '/bin/bwrap'].includes(program)) {
    return {
      detail: `AppArmor blocks this copy of Bubblewrap: ${program}.`,
      note: 'Ubuntu\'s own rule allows only /usr/bin/bwrap. Put /usr/bin first in your PATH, and try again.',
    }
  }
  const ready = RULES.find(file => system.read(file) !== undefined)
  const turnOn = `sudo apparmor_parser -r ${ready ?? RULE}`
  // A copy, because an upgrade of Ubuntu removes the original. A link to nothing then stops the AppArmor service.
  // An older guide made such a link, so take it away first.
  const copy = (from: string): string => `sudo cp --remove-destination ${from} ${RULE}`
  // The package also turns on rules for Samba, PHP and other programs, so take this one file and install nothing.
  const steps = ready
    ? [turnOn]
    : system.read(UBUNTU_RULE) !== undefined
      ? [copy(UBUNTU_RULE), turnOn]
      : ['sudo apt update; cd "$(mktemp -d)"', 'apt-get download apparmor-profiles', 'dpkg-deb -x apparmor-profiles_*.deb .', copy(UBUNTU_RULE.slice(1)), `${turnOn}; cd -`]
  return {
    detail: `${SANDBOX} AppArmor blocks it.`,
    // The shell reads all lines before it runs the first one, so a password question cannot swallow the rest.
    command: steps.join(' &&\n'),
    note: [
      ready
        ? 'This turns on the rule in that file.'
        : 'This turns on Ubuntu\'s own rule for Bubblewrap. It counts for every program that uses Bubblewrap, such as Flatpak. Other programs do not change.',
      'It needs sudo, because the rule is part of the system.',
      'More about it: https://pulld.dev/docs/limits-and-failures/#ubuntu-2404-blocks-the-sandbox',
    ].join('\n'),
  }
}

function explainLinux(path: string | undefined, system: LinuxSystem): SandboxProblem {
  const insideContainer: SandboxProblem | undefined = isContainer(system)
    ? { detail: 'The sandbox for reviews can\'t start inside this container.', note: 'Open a terminal on the machine itself, outside the container, and try again there.' }
    : undefined
  const program = system.find('bwrap', path)
  if (!program) {
    if (insideContainer && system.run('unshare', ['--user', 'true']) !== undefined)
      return insideContainer
    const install = INSTALL_BUBBLEWRAP.find(([manager]) => system.find(manager, path))
    return { detail: 'Bubblewrap is not installed.', command: install?.[1] ?? INSTALL_WITH_APT }
  }
  if (insideContainer)
    return insideContainer

  const says = system.run(program, BWRAP_PROBE_ARGS) ?? ''
  // On a normal machine, this file maps all users. systemd gives a service with PrivateTmp a namespace with one user.
  const users = system.read('/proc/self/uid_map')
  if (/new namespace/i.test(says) && users !== undefined && !/^0\s+0\s+4294967295$/.test(users)) {
    return {
      detail: `${SANDBOX} it cannot start from this service.`,
      command: 'pulldemon service install --force',
      note: 'An older Pulldemon wrote PrivateTmp=yes into the service file. systemd then starts the service in a place where Ubuntu allows no sandbox. This command writes the file again, without that line.',
    }
  }
  if (/uid map: permission denied/i.test(says) && readSetting(system, 'kernel/apparmor_restrict_unprivileged_userns') === '1')
    return explainAppArmor(program, system)
  const turnedOff = ['kernel/unprivileged_userns_clone', 'user/max_user_namespaces'].find(name => readSetting(system, name) === '0')
  if (turnedOff && /namespace/i.test(says)) {
    return {
      detail: `${SANDBOX} this system does not let it start.`,
      note: `The setting ${turnedOff.replace('/', '.')} is 0, so no program can make a sandbox of its own. It counts for the whole machine, so the person who manages it decides.`,
    }
  }
  // eslint-disable-next-line no-control-regex
  const line = says.split('\n')[0]!.replace(/[\u0000-\u001F\u007F-\u009F]+/g, '')
  return {
    detail: `${SANDBOX} it does not start.`,
    note: `${line ? `It says: ${line}` : 'Try again. A busy machine can be too slow.'}\n\nIf you are stuck, ask us: https://discord.gg/275MBUBvgP`,
  }
}

/** Finds out why the sandbox does not start, from what really fails on this machine. */
export function explainMissingSandbox(platform: NodeJS.Platform, path: string | undefined, system: LinuxSystem = THIS_SYSTEM): SandboxProblem {
  return platform === 'darwin'
    ? {
        detail: 'macOS did not start a program in our sandbox.',
        command: '/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true',
        note: 'If that command prints nothing, the fault is in our rules. Please tell us: https://github.com/harlan-zw/pulld/issues',
      }
    : explainLinux(path, system)
}
