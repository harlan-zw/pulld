import type { OnboardExecFn } from './onboard.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import type { WatchSettings } from './watch/settings.ts'
import type { WatchCommandOptions } from './watch/setup.ts'
import type { WatchState } from './watch/state.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { requestControl, startControlServer } from './control.ts'
import { localProfilePath } from './local-readiness.ts'
import { runLocalReview } from './local-review.ts'
import { loadDaemonProfile } from './profile.ts'
import { readAccountId } from './trust-facts.ts'
import { err, ok } from './types.ts'
import { createPullRequestEventStream } from './watch/events.ts'
import { createPullRequestPoller } from './watch/github.ts'
import { runWatch } from './watch/loop.ts'
import { isWatchServiceInstalled } from './watch/service.ts'
import { readWatchSettings, watchPaths, writeWatchSettings } from './watch/settings.ts'
import { createReadyCheck, explainNotReady, explainNotReadyBriefly, readRequestedSettings, runProgram } from './watch/setup.ts'
import { createWatchState, readWatchState, resumeWatchState, writeWatchState } from './watch/state.ts'
import { createOwnerReader, createReviewSteps } from './watch/steps.ts'
import { AI_RULE, formatWatchEvent } from './watch/text.ts'
import { formatDay, formatTrialEnd, trialEndsAt } from './watch/trial.ts'
import { LOGIN_RETRY_MS } from './watch/turns.ts'

function openState(path: string, settings: WatchSettings, now: number): { state: WatchState, notice?: string } {
  const saved = readWatchState(path)
  if (saved._tag === 'Ok')
    return { state: saved.value ? resumeWatchState(saved.value, settings.repositories, settings.dailyLimit, now) : createWatchState(settings.repositories, settings.dailyLimit, now) }
  const kept = `${path}.damaged`
  renameSync(path, kept)
  return { state: createWatchState(settings.repositories, settings.dailyLimit, now), notice: `The saved progress was damaged, so Pulldemon starts again. The old file is ${kept}` }
}

/** Stops on Ctrl+C, on a service stop, and when the terminal closes. An AI run must never outlive the watcher. */
function stopOnSignals(): { signal: AbortSignal, release: () => void } {
  const controller = new AbortController()
  const names = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  const stop = (): void => controller.abort()
  for (const name of names)
    process.on(name, stop)
  // A closed terminal also refuses every later line. That must not end the process before it stops the AI run.
  for (const stream of [process.stdout, process.stderr])
    stream.on('error', stop)
  return {
    signal: controller.signal,
    release: () => {
      for (const name of names)
        process.off(name, stop)
      // The last lines can still be on their way, so the streams keep this handler until the process ends.
    },
  }
}

export async function runWatchCommand(options: WatchCommandOptions): Promise<Result<undefined, TaskFailure>> {
  const { env, cwd, stdout, json } = options
  const paths = watchPaths(env)
  const settings = readRequestedSettings(options)
  if (settings._tag === 'Err')
    return settings
  const { repositories, dailyLimit, until } = settings.value
  const installed = isWatchServiceInstalled({ env, ...(options.platform ? { platform: options.platform } : {}) })
  const trialEnd = until === undefined ? undefined : { at: trialEndsAt(until), text: formatTrialEnd({ until, repositories, installed }) }
  if (trialEnd && Date.now() >= trialEnd.at) {
    stdout(json ? `${JSON.stringify({ time: new Date().toISOString(), _tag: 'Ended' })}\n` : trialEnd.text)
    return ok(undefined)
  }

  const profilePath = localProfilePath(env)
  const profile = await loadDaemonProfile(profilePath)
  if (profile._tag === 'Err')
    return profile

  const checkReady = createReadyCheck(options, profile.value)
  const ready = await checkReady()
  // Someone types the repos at setup, so say it now. A later start has nobody to tell, so it waits and shows the reason.
  if (ready._tag === 'Err' && options.repositories.length > 0)
    return err({ _tag: 'Configuration', message: `Can't watch yet. ${explainNotReady(ready.error)}` })

  let state: WatchState | undefined
  const instanceId = randomUUID()
  const server = await startControlServer({
    path: paths.socket,
    handle: async (command) => {
      if (command === 'identity' && state)
        return ok({ id: instanceId, pid: process.pid })
      if (command === 'status' && state)
        return ok(state as unknown as JsonValue)
      return err({ _tag: 'Configuration', message: `The watcher does not know "${command}".` })
    },
  }).then(ok, (error: Error) => err<TaskFailure>({
    _tag: 'Configuration',
    message: /already running/.test(error.message) ? 'Pulldemon already watches on this machine. See it with: npx pulldemon status' : `Can't start: ${error.message}`,
  }))
  if (server._tag === 'Err')
    return server

  const stop = options.signal ? { signal: options.signal, release: () => {} } : stopOnSignals()
  try {
    writeWatchSettings(paths.settings, settings.value)
    const opened = openState(paths.state, settings.value, Date.now())
    state = opened.state
    const watched = state
    const print = (text: string): void => {
      if (!json)
        stdout(text)
    }
    if (opened.notice)
      print(`${opened.notice}\n\n`)
    print(`Watching ${repositories.join(', ')} for your pull requests.\nReviews run on this machine, so they arrive only while it is on.\n${AI_RULE}\nAt most ${dailyLimit} reviews a day. They never block a merge. Press Ctrl+C to stop.\n${until === undefined ? '' : `The trial ends after ${formatDay(until)}.\n`}\n`)

    // A stop ends each `gh` call too. A half-sent comment is safe to send again at the next start.
    const exec: OnboardExecFn = options.exec ?? ((command, args, execOptions) => runProgram(command, args, { ...execOptions, signal: stop.signal }))
    if (ready._tag === 'Err') {
      print(`Can't review yet. ${explainNotReady(ready.error)}\nPulldemon checks again before each review.\n\n`)
      // Nobody reads the log of a background service, so `status` must say it too. Keep a saved plan-limit pause intact.
      if (!(watched.pause?.kind === 'limit' && watched.pause.until > Date.now()))
        watched.pause = { kind: 'login', reason: explainNotReadyBriefly(ready.error), until: Date.now() + LOGIN_RETRY_MS }
    }

    const readOwner = createOwnerReader({
      profile: profile.value,
      profilePath,
      readAccountId: async (path) => {
        const answer = await exec('gh', ['api', path]).catch(() => undefined)
        return answer?.exitCode === 0 ? readAccountId(answer.stdout) : undefined
      },
    })
    const pollers = new Map(repositories.map(repository => [repository, createPullRequestPoller({ exec, repository, readOwner })]))
    const end = await runWatch({
      state: watched,
      save: next => writeWatchState(paths.state, next),
      poll: repository => pollers.get(repository)!(),
      steps: createReviewSteps({
        cwd,
        exec,
        checkReady,
        runReview: review => runLocalReview({
          ...review,
          ...(options.platform ? { platform: options.platform } : {}),
          ...(options.probeSandbox ? { probeSandbox: options.probeSandbox } : {}),
          ...(options.drivers ? { drivers: options.drivers } : {}),
          ...(options.exec ? { exec: options.exec } : {}),
        }),
      }),
      ...(trialEnd ? { until: trialEnd.at } : {}),
      signal: stop.signal,
      ...(!options.exec
        ? {
            createEventStream: onEvent => createPullRequestEventStream({
              onEvent,
              spawn: (command, args) => spawn(command, [...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }),
            }),
          }
        : {}),
      onEvent: event => stdout(json ? `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n` : formatWatchEvent(event, watched, Date.now())),
    })
    print(end._tag === 'Ended' ? `\n${trialEnd!.text}` : '\nStopped. New commits wait until you start Pulldemon again.\n')
    return ok(undefined)
  }
  finally {
    stop.release()
    await server.value.close()
  }
}

/** Reads the running watcher's unique instance id and pid from its socket, or undefined when none answers. */
export async function readWatchIdentity(env: NodeJS.ProcessEnv): Promise<{ id: string, pid: number } | undefined> {
  const answer = await requestControl({ path: watchPaths(env).socket, command: 'identity', args: {}, timeoutMs: 2000 })
  if (answer?._tag !== 'Ok' || !answer.value || typeof answer.value !== 'object' || Array.isArray(answer.value))
    return undefined
  if (typeof answer.value.id !== 'string' || typeof answer.value.pid !== 'number')
    return undefined
  return { id: answer.value.id, pid: answer.value.pid }
}

export interface WatchReport {
  live: boolean
  state: WatchState
  /** The last day of a trial. */
  until?: string
}

/** Asks the running watcher, or reads what the last one left. Undefined means that nobody ever watched here. */
export async function readWatch(env: NodeJS.ProcessEnv): Promise<Result<WatchReport | undefined, TaskFailure>> {
  const paths = watchPaths(env)
  const answer = await requestControl({ path: paths.socket, command: 'status', args: {}, timeoutMs: 5000 })
  if (answer?._tag === 'Err')
    return answer
  const settings = readWatchSettings(paths.settings)
  if (settings._tag === 'Err')
    return settings
  const trial = settings.value?.until === undefined ? {} : { until: settings.value.until }
  if (answer)
    return ok({ live: true, state: answer.value as unknown as WatchState, ...trial })
  const saved = readWatchState(paths.state)
  if (saved._tag === 'Err')
    return saved
  if (saved.value)
    return ok({ live: false, state: saved.value, ...trial })
  // Set up, but it never ran. That is worth saying.
  return ok(settings.value ? { live: false, state: createWatchState(settings.value.repositories, settings.value.dailyLimit, Date.now()), ...trial } : undefined)
}
