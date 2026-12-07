#!/usr/bin/env node
import type { JsonValue, Result } from './types.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { runActionFromEnv } from './action.ts'
import { parseCliArguments } from './cli-arguments.ts'
import { collectRoutineContext } from './collectors.ts'
import { err, ok } from './types.ts'

function writeResult(result: Result<JsonValue>, json: boolean): number {
  if (result._tag === 'Err') {
    const text = json ? JSON.stringify(result) : result.error.message
    process.stderr.write(`${text}\n`)
    return 1
  }
  if (json)
    process.stdout.write(`${JSON.stringify(result.value)}\n`)
  return 0
}

async function main(args: string[]): Promise<number> {
  if (args[0] === 'collect') {
    const parsed = parseCliArguments(args)
    if (parsed._tag === 'Err')
      return writeResult(parsed, args.includes('--json'))
    if (parsed.value._tag !== 'Collect')
      return writeResult(err({ _tag: 'Configuration', message: 'Invalid collect arguments.' }), args.includes('--json'))

    const command = parsed.value
    const repo = command.repo?.trim() || process.env.GITHUB_REPOSITORY?.trim() || ''
    if (!repo)
      return writeResult(err({ _tag: 'Configuration', message: 'collect requires --repo owner/name (or GITHUB_REPOSITORY).' }), command.json)
    const defaultBranch = command.defaultBranch?.trim() || process.env.DEFAULT_BRANCH?.trim() || 'main'
    const githubToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || undefined

    const collected = await collectRoutineContext(command.routine, {
      repository: repo,
      defaultBranch,
      workspaceDir: process.cwd(),
      ...(githubToken ? { githubToken } : {}),
    })
    if (collected._tag === 'Err')
      return writeResult(collected, command.json)

    const payloadJson = `${JSON.stringify(collected.value, null, 2)}\n`
    if (command.outFile) {
      const outPath = resolve(process.cwd(), command.outFile)
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, payloadJson, 'utf8')
    }
    if (command.json || !command.outFile)
      process.stdout.write(payloadJson)
    return 0
  }

  const effectiveArgs = args[0] === 'action' ? args : ['action', ...args]
  const parsed = parseCliArguments(effectiveArgs)
  if (parsed._tag === 'Err')
    return writeResult(parsed, args.includes('--json'))

  const command = parsed.value
  if (command._tag !== 'Action') {
    return writeResult(
      err({ _tag: 'Configuration', message: 'The standalone Pulld action bundle only supports the action command.' }),
      args.includes('--json'),
    )
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(command.promptFile ? { INPUT_PROMPT_FILE: command.promptFile } : {}),
  }

  const outcome = await runActionFromEnv(env, {
    ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
    ...(command.token ? { relayToken: command.token } : {}),
    ...(command.prompt ? { prompt: command.prompt } : {}),
    ...(command.agent ? { agent: command.agent } : {}),
    ...(command.model ? { model: command.model } : {}),
    ...(command.allowedOutputs ? { allowedOutputs: command.allowedOutputs } : {}),
    ...(command.verifyCommand ? { verifyCommand: command.verifyCommand } : {}),
    ...(command.maxVerifyRounds !== undefined ? { maxVerifyRounds: command.maxVerifyRounds } : {}),
    ...(command.trustTier ? { trustTier: command.trustTier } : {}),
    ...(command.waitForDaemonSec !== undefined ? { waitForDaemonSec: command.waitForDaemonSec } : {}),
    ...(command.skipSnapshot ? { skipSnapshot: true } : {}),
    ...(command.dryRun ? { dryRun: true } : {}),
  })

  if (outcome._tag === 'Err')
    return writeResult(outcome, command.json)

  const code = writeResult(ok(outcome.value as unknown as JsonValue), command.json)
  return outcome.value.shouldFail ? 1 : code
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error: unknown) => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'OPERATION_FAILED'
  const message = `Pulld action failed (${code}). Check configuration and workflow permissions.`
  process.stderr.write(`${process.argv.includes('--json') ? JSON.stringify({ _tag: 'Err', error: { _tag: 'Permanent', message } }) : message}\n`)
  process.exitCode = 1
})
