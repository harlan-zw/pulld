import type { Result } from './types.ts'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { claudeEnvironment } from './claude-environment.ts'
import { readClaudeLoginState } from './claude-readiness.ts'
import { findProgram } from './sandbox.ts'
import { err, ok } from './types.ts'

/** One true sentence about what is wrong, and the one command that comes next. */
export interface SetupProblem {
  detail: string
  command: string
}

const execute = promisify(execFile)

const INSTALL_BUBBLEWRAP = [
  ['apt-get', 'sudo apt install bubblewrap'],
  ['dnf', 'sudo dnf install bubblewrap'],
  ['pacman', 'sudo pacman -S bubblewrap'],
  ['zypper', 'sudo zypper install bubblewrap'],
  ['apk', 'sudo apk add bubblewrap'],
] as const

// Lets this one program create the namespaces that a sandbox needs. Other programs stay restricted.
const ALLOW_IN_APPARMOR = String.raw`printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap && sudo systemctl reload apparmor`

function readKernelSetting(name: string): string | undefined {
  try {
    return readFileSync(`/proc/sys/${name}`, 'utf8').trim()
  }
  catch {
    // Most kernels have only some of these settings. A missing one blocks nothing.
    return undefined
  }
}

/** Tells a missing Bubblewrap from one that the system blocks. */
export function explainMissingSandbox(platform: NodeJS.Platform, path: string | undefined, readSetting = readKernelSetting): SetupProblem {
  if (platform === 'darwin')
    return { detail: 'The macOS sandbox does not start.', command: 'sandbox-exec -p "(version 1)(allow default)" /usr/bin/true' }
  if (!findProgram('bwrap', path)) {
    const install = INSTALL_BUBBLEWRAP.find(([manager]) => findProgram(manager, path))
    return { detail: 'Bubblewrap is not installed.', command: install?.[1] ?? 'sudo apt install bubblewrap' }
  }
  if (readSetting('kernel/unprivileged_userns_clone') === '0')
    return { detail: 'Bubblewrap is installed, but a system setting blocks it.', command: 'sudo sysctl -w kernel.unprivileged_userns_clone=1' }
  if (readSetting('user/max_user_namespaces') === '0')
    return { detail: 'Bubblewrap is installed, but a system setting blocks it.', command: 'sudo sysctl -w user.max_user_namespaces=15000' }
  if (readSetting('kernel/apparmor_restrict_unprivileged_userns') === '1')
    return { detail: 'Bubblewrap is installed, but AppArmor blocks it.', command: ALLOW_IN_APPARMOR }
  return { detail: 'Bubblewrap is installed, but it does not start. The next command shows why.', command: 'bwrap --ro-bind / / true' }
}

/** Checks the installed Claude Code. `login` is the file that the sandbox needs, when there is a sandbox. */
export async function checkClaude(
  env: NodeJS.ProcessEnv,
  login: Result<string, SetupProblem> | undefined,
  timeoutMs?: number,
): Promise<Result<void, SetupProblem>> {
  if (login?._tag === 'Err') {
    return env.CLAUDE_CODE_OAUTH_TOKEN?.trim() && login.error.command === 'claude auth login'
      ? err({ detail: 'Pulldemon can\'t use CLAUDE_CODE_OAUTH_TOKEN yet. It needs the login that Claude Code saves.', command: login.error.command })
      : login
  }
  const cannotStart = err({ detail: 'Claude Code cannot start. Install it again.', command: 'curl -fsSL https://claude.ai/install.sh | bash' })
  const state = await readClaudeLoginState({ env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
  switch (state) {
    case 'SignedIn':
      return ok(undefined)
    case 'SignedOut':
      return err({ detail: 'Claude Code is not signed in.', command: 'claude auth login' })
    case 'CannotStart':
      return cannotStart
    case 'NoAnswer':
      return err({ detail: 'Claude Code did not answer.', command: 'claude auth status' })
    case 'TooOld':
      break
    default: {
      // Old versions do not know this question. A version that cannot start fails on every question.
      const version = await execute('claude', ['--version'], { env: claudeEnvironment(env), timeout: 5000, killSignal: 'SIGKILL' }).then(({ stdout }) => stdout, () => '')
      if (!version)
        return cannotStart
      if (!/^(?:1\.|2\.0\.)/.test(version))
        return err({ detail: 'Claude Code could not say if you are signed in.', command: 'claude auth status' })
    }
  }
  return err({ detail: 'Your Claude Code is too old to say if you are signed in.', command: 'claude update' })
}
