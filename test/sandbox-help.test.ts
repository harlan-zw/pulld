import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { formatDoctorReport, runDoctor } from '../src/index.ts'
import { explainMissingSandbox } from '../src/sandbox-help.ts'

// What Bubblewrap itself said on hosted Ubuntu 22.04, 24.04 and 26.04, and in Docker and Podman there.
const BLOCKED_BY_APPARMOR = 'bwrap: setting up uid map: Permission denied'
const NO_NAMESPACE = 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces. See <https://deb.li/bubblewrap> or <file:///usr/share/doc/bubblewrap/README.Debian.gz>.'
const NO_NAMESPACE_AS_ROOT = 'bwrap: Creating new namespace failed: Operation not permitted'
const LIMIT_REACHED = 'bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)'

const RULE = '/usr/share/apparmor/extra-profiles/bwrap-userns-restrict'
const TURN_ON_RULE = [
  'sudo apt update; cd "$(mktemp -d)" &&',
  'apt-get download apparmor-profiles &&',
  'dpkg-deb -x apparmor-profiles_*.deb . &&',
  'sudo cp usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap &&',
  'sudo apparmor_parser -r /etc/apparmor.d/bwrap; cd -',
].join('\n')

interface Machine {
  programs?: Record<string, string>
  settings?: Record<string, string>
  /** The files that exist, with their text when it matters. */
  files?: string[] | Record<string, string>
  /** What each program says when it fails. A program that is not here works. */
  says?: Record<string, string>
  env?: NodeJS.ProcessEnv
}

function explain({ programs = { 'bwrap': '/usr/bin/bwrap', 'apt-get': '/usr/bin/apt-get' }, settings = {}, files = [], says = {}, env = {} }: Machine) {
  const texts: Record<string, string> = Array.isArray(files) ? Object.fromEntries(files.map(file => [file, ''])) : files
  return explainMissingSandbox('linux', env, {
    find: name => programs[name],
    read: file => texts[file] ?? settings[file.replace('/proc/sys/', '')],
    run: program => says[program],
  })
}

const RESTRICTED = { 'kernel/apparmor_restrict_unprivileged_userns': '1' }

describe('ubuntu blocks Bubblewrap', () => {
  const blocked: Machine = { settings: RESTRICTED, says: { '/usr/bin/bwrap': BLOCKED_BY_APPARMOR } }

  it('gives the commands that turn on Ubuntu\'s own rule, what they do, and why they need sudo', () => {
    expect(explain(blocked)).toEqual({
      detail: 'Bubblewrap, the sandbox for reviews, is installed, but AppArmor blocks it.',
      command: TURN_ON_RULE,
      note: 'This turns on Ubuntu\'s own rule for Bubblewrap. Nothing changes for other programs. It needs sudo, because the rule is part of the system.',
    })
  })

  it('downloads nothing when the rule is already on the disk', () => {
    expect(explain({ ...blocked, files: [RULE] }).command).toBe(`sudo cp ${RULE} /etc/apparmor.d/bwrap &&\nsudo apparmor_parser -r /etc/apparmor.d/bwrap`)
  })

  it('never installs the whole package, because it also locks down Samba, PHP and other programs', () => {
    expect(explain(blocked).command).not.toContain('install')
  })

  it.each(['/etc/apparmor.d/bwrap-userns-restrict', '/etc/apparmor.d/bwrap'])('only turns on the rule in %s when it is there and off', (file) => {
    expect(explain({ ...blocked, files: [file] }).command).toBe(`sudo apparmor_parser -r ${file}`)
  })

  it('names a copy that no rule covers', () => {
    const problem = explain({ settings: RESTRICTED, programs: { bwrap: '/opt/bin/bwrap' }, says: { '/opt/bin/bwrap': BLOCKED_BY_APPARMOR } })
    expect(problem.detail).toBe('AppArmor blocks this copy of Bubblewrap: /opt/bin/bwrap.')
    expect(problem.command).toBeUndefined()
    expect(problem.note).toContain('/usr/bin/bwrap')
  })

  it('believes what Bubblewrap says, not the setting alone', () => {
    expect(explain({ ...blocked, says: { '/usr/bin/bwrap': 'bwrap: Can\'t find source path /nix: No such file or directory' } }).command).toBeUndefined()
    expect(explain({ ...blocked, settings: { ...RESTRICTED, 'kernel/apparmor_restrict_unprivileged_userns': '0' } }).command).toBeUndefined()
  })
})

describe('another reason', () => {
  it.each([
    ['apt-get', 'sudo apt update; sudo apt install bubblewrap'],
    ['dnf', 'sudo dnf install bubblewrap'],
    ['pacman', 'sudo pacman -S bubblewrap'],
    ['zypper', 'sudo zypper install bubblewrap'],
    ['apk', 'sudo apk add bubblewrap'],
  ])('gives the install command for %s', (manager, command) => {
    expect(explain({ programs: { [manager]: `/usr/bin/${manager}` } })).toEqual({ detail: 'Bubblewrap is not installed.', command })
  })

  it.each<[string, Machine]>([
    ['Docker on Ubuntu', { files: ['/.dockerenv'], settings: RESTRICTED, says: { '/usr/bin/bwrap': NO_NAMESPACE } }],
    ['Docker as root', { files: ['/.dockerenv'], says: { '/usr/bin/bwrap': NO_NAMESPACE_AS_ROOT } }],
    ['Podman', { files: ['/run/.containerenv'], says: { '/usr/bin/bwrap': NO_NAMESPACE_AS_ROOT } }],
    ['a system container that AppArmor blocks', { files: { '/run/systemd/container': 'lxc' }, settings: RESTRICTED, says: { '/usr/bin/bwrap': BLOCKED_BY_APPARMOR } }],
    ['Docker without Bubblewrap', { files: ['/.dockerenv'], programs: { 'apt-get': '/usr/bin/apt-get' }, says: { unshare: 'unshare: unshare failed: Operation not permitted' } }],
  ])('sends a person out of the container: %s', (_name, machine) => {
    expect(explain(machine)).toEqual({
      detail: 'The sandbox for reviews can\'t start inside this container.',
      note: 'Open a terminal on the machine itself, outside the container, and try again there.',
    })
  })

  it('still installs Bubblewrap in a container that allows it', () => {
    expect(explain({ files: ['/.dockerenv'], programs: { 'apt-get': '/usr/bin/apt-get' } }).command).toBe('sudo apt update; sudo apt install bubblewrap')
  })

  it.each([
    ['kernel.unprivileged_userns_clone', { 'kernel/unprivileged_userns_clone': '0' }, NO_NAMESPACE],
    ['user.max_user_namespaces', { 'user/max_user_namespaces': '0' }, LIMIT_REACHED],
  ])('names the setting %s, and leaves the decision to the person who manages the machine', (name, settings, text) => {
    const problem = explain({ settings, says: { '/usr/bin/bwrap': text } })
    expect(problem.detail).toBe('Bubblewrap, the sandbox for reviews, is installed, but this system does not let it start.')
    expect(problem.command).toBeUndefined()
    expect(problem.note).toContain(name)
  })

  it('moves WSL 1 to WSL 2, with the name of this Linux', () => {
    const wsl = { 'kernel/osrelease': '4.4.0-26100-Microsoft' }
    expect(explain({ settings: wsl, programs: {}, env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' } })).toEqual({
      detail: 'This is WSL 1, and the sandbox for reviews needs WSL 2.',
      note: 'Change it in PowerShell on Windows, then try again:\n  wsl --set-version Ubuntu-24.04 2',
    })
  })

  it('treats WSL 2 like any other Linux, although systemd calls it a container', () => {
    const wsl: Machine = { settings: { 'kernel/osrelease': '6.18.58.1-microsoft-standard-WSL2' }, files: { '/run/systemd/container': 'wsl' } }
    expect(explain({ ...wsl, programs: { 'apt-get': '/usr/bin/apt-get' } }).command).toBe('sudo apt update; sudo apt install bubblewrap')
    expect(explain({ ...wsl, says: { '/usr/bin/bwrap': 'bwrap: new' } }).detail).toContain('it does not start')
  })

  it('shows what Bubblewrap says when nothing else fits, without control characters', () => {
    expect(explain({ says: { '/usr/bin/bwrap': 'bwrap: Something \u001B[2Jnew\nmore' } })).toEqual({
      detail: 'Bubblewrap, the sandbox for reviews, is installed, but it does not start.',
      note: 'It says: bwrap: Something [2Jnew\n\nIf you are stuck, ask us: https://discord.gg/275MBUBvgP',
    })
  })
})

describe('where a person reads it', () => {
  it('never offers a way around the sandbox', async () => {
    const machines: Machine[] = [
      { settings: RESTRICTED, says: { '/usr/bin/bwrap': BLOCKED_BY_APPARMOR } },
      { settings: { 'kernel/unprivileged_userns_clone': '0' }, says: { '/usr/bin/bwrap': NO_NAMESPACE } },
      { files: ['/.dockerenv'], says: { '/usr/bin/bwrap': NO_NAMESPACE } },
      { programs: {} },
      { says: { '/usr/bin/bwrap': 'bwrap: new' } },
    ]
    for (const machine of machines)
      expect(JSON.stringify(explain(machine))).not.toMatch(/unsafe|sysctl|restrict_unprivileged/)
  })

  it('keeps commands on lines of their own in doctor', async () => {
    const remedy = `Run this, then try again:\n  one &&\n  two\n\nWhy.`
    const report = await runDoctor({ env: { PATH: '' }, platform: 'linux', drivers: [], checkSandbox: () => ({ status: 'fail', detail: 'Blocked.', remedy }) })
    expect(formatDoctorReport(report)).toContain('[FAIL] OS sandbox: Blocked.\n       Fix: Run this, then try again:\n         one &&\n         two\n\n       Why.\n')
  })

  it('has the same commands in the guide', async () => {
    const guide = await readFile(join(import.meta.dirname, '../docs/limits-and-failures.md'), 'utf8')
    expect(guide).toContain(`\`\`\`bash\n${TURN_ON_RULE}\n\`\`\``)
  })
})
