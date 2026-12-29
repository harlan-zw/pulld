import type { Result, TaskFailure } from '../types.ts'
import type { WatchExec } from './github.ts'
import type { InstalledWatchService, WatchServiceOptions } from './service.ts'
import type { ReadyAi, WatchCommandOptions } from './setup.ts'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { localProfilePath } from '../local-readiness.ts'
import { loadDaemonProfile } from '../profile.ts'
import { err, ok } from '../types.ts'
import { readWatchIdentity } from '../watch.ts'
import { createPullRequestPoller } from './github.ts'
import { createKeyFile, keyFileLines } from './keys.ts'
import { installWatchService, isWatchServiceInstalled, readWatchServicePid, serviceEnvironment, uninstallWatchService, watchLogCommand } from './service.ts'
import { watchPaths, writeWatchSettings } from './settings.ts'
import { createReadyCheck, explainNotReady, readRequestedSettings, runProgram } from './setup.ts'
import { AI_RULE } from './text.ts'
import { formatDay, formatTrialEnd, trialEndsAt } from './trial.ts'

const START_WAIT_MS = 15_000
const START_CHECK_MS = 250

export interface InstallWatchOptions extends WatchCommandOptions {
  dryRun: boolean
  service?: Pick<WatchServiceOptions, 'nodeBin' | 'pulldemonBin' | 'uid'>
  startWaitMs?: number
}

const refuse = (message: string): Result<never, TaskFailure> => err({ _tag: 'Configuration', message })

/** Tells the person which file to fill in, and with which lines. No key is ever part of the text. */
function explainKeyFile(path: string, { program, env }: ReadyAi): string {
  const lines = keyFileLines(program, env)
  if (lines.length === 0)
    return 'Not installed. Reviews work in this terminal only, because of a setting that a background service can\'t see.\n\nKeep this terminal open instead:\n  npx pulldemon watch'
  createKeyFile(path)
  const needsKey = lines.some(line => line.endsWith('='))
  return [
    `Not installed yet. Your ${needsKey ? 'key works' : 'model works'} in this terminal, but a background service can't see ${needsKey ? 'it' : 'its settings'}.`,
    '',
    'Open this file in your editor. Only you can read it:',
    `  ${path}`,
    '',
    `Add ${lines.length === 1 ? 'this line' : 'these lines'}${needsKey ? ', with your own value after each empty = sign' : ''}:`,
    ...lines.map(line => `  ${line}`),
    '',
    'Then run the same command again. Pulldemon never prints a value from this file, and never saves one anywhere else.',
  ].join('\n')
}

/** Checks what the background service will see, and names what works only in this terminal. */
async function checkBackground(options: InstallWatchOptions, repositories: string[]): Promise<Result<ReadyAi, TaskFailure>> {
  const backgroundEnv = serviceEnvironment(options.env)
  const profile = await loadDaemonProfile(localProfilePath(backgroundEnv))
  if (profile._tag === 'Err')
    return profile
  const exec: WatchExec = options.exec ?? ((command, args) => runProgram(command, args, { env: backgroundEnv }))
  for (const repository of repositories) {
    const answer = await createPullRequestPoller({ exec, repository, readOwner: async () => ok({ _tag: 'SomeoneElse' }) })()
    if (answer._tag === 'Err')
      return refuse(`Not installed. ${answer.error.message}`)
  }
  const background = await createReadyCheck({ ...options, env: backgroundEnv }, profile.value)()
  if (background._tag === 'Ok')
    return background
  const here = await createReadyCheck(options, profile.value)()
  return here._tag === 'Err'
    ? refuse(`Not installed. ${explainNotReady(here.error)}`)
    : refuse(explainKeyFile(watchPaths(options.env).keys, here.value))
}

/** Sets up the background service, and says that it runs only after the running watcher answered. */
export async function installWatch(options: InstallWatchOptions): Promise<Result<string, TaskFailure>> {
  const settings = readRequestedSettings(options)
  if (settings._tag === 'Err')
    return settings
  const service: WatchServiceOptions = {
    env: options.env,
    ...options.service,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.exec ? { exec: options.exec } : {}),
  }
  if (options.dryRun) {
    const planned = await installWatchService({ ...service, dryRun: true })
    return planned._tag === 'Err' ? planned : ok(formatPlan(planned.value))
  }

  if (!isWatchServiceInstalled(service) && await readWatchIdentity(options.env) !== undefined)
    return refuse('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.')
  const { repositories, until } = settings.value
  if (until !== undefined && Date.now() >= trialEndsAt(until))
    return refuse(formatTrialEnd({ until, repositories, installed: true }).trimEnd())
  const checked = await checkBackground(options, repositories)
  if (checked._tag === 'Err')
    return checked
  const before = await readWatchIdentity(options.env)
  if (!isWatchServiceInstalled(service) && before !== undefined)
    return refuse('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.')
  const settingsPath = watchPaths(options.env).settings
  const previousSettings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : undefined
  let rolledBack = false
  const restoreSettings = (): void => {
    if (rolledBack)
      return
    rolledBack = true
    if (previousSettings !== undefined)
      writeFileSync(settingsPath, previousSettings, { mode: 0o600 })
    else
      rmSync(settingsPath, { force: true })
  }
  let installed: Result<InstalledWatchService, TaskFailure>
  try {
    writeWatchSettings(settingsPath, settings.value)
    installed = await installWatchService({ ...service, onRollback: restoreSettings })
  }
  catch (error) {
    restoreSettings()
    throw error
  }
  if (installed._tag === 'Err') {
    restoreSettings()
    return installed
  }

  const deadline = Date.now() + (options.startWaitMs ?? START_WAIT_MS)
  for (;;) {
    const [current, servicePid] = await Promise.all([readWatchIdentity(options.env), readWatchServicePid(service)])
    const ownsSocket = current !== undefined && (
      servicePid._tag === 'Running'
        ? current.pid === servicePid.pid
        : servicePid._tag === 'Unknown' && current.id !== before?.id
    )
    if (ownsSocket)
      break
    if (Date.now() > deadline) {
      if (previousSettings !== undefined)
        restoreSettings()
      return current !== undefined
        ? refuse('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.')
        : refuse(`The background service is installed, but it did not start.\n\nSee why:\n  ${watchLogCommand(service)}`)
    }
    await wait(START_CHECK_MS)
  }
  return ok([
    `Pulldemon now watches ${repositories.join(', ')} in the background. It starts again when you log in.`,
    AI_RULE,
    '',
    '  See what it does:  pulldemon status',
    '  Stop it for good:  pulldemon watch --uninstall',
    '',
    ...(installed.value.lingerCommand ? ['Reviews stop when you log out of this machine. To keep them on, run:', `  ${installed.value.lingerCommand}`, ''] : []),
    ...(until === undefined ? [] : [`The trial ends after ${formatDay(until)}.`, '']),
  ].join('\n'))
}

function formatPlan({ unitPath, content, commands }: InstalledWatchService): string {
  return ['Nothing changed. This is what --install would do.', '', `Write ${unitPath}:`, '', content.trimEnd(), '', 'Then run:', ...commands.map(command => `  ${command}`), ''].join('\n')
}

export async function uninstallWatch(options: WatchCommandOptions): Promise<Result<string, TaskFailure>> {
  const removed = await uninstallWatchService({
    env: options.env,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.exec ? { exec: options.exec } : {}),
  })
  if (removed._tag === 'Err')
    return removed
  return ok(removed.value.removed
    ? 'Pulldemon no longer runs in the background. Your settings and past results stay on this machine.\n'
    : 'Pulldemon does not run in the background here. Nothing changed.\n')
}
