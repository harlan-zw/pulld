import type { JobSpec } from '../src/protocol.ts'
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../src/index.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { detectSandboxBackend, prepareJobSandbox } from '../src/sandbox.ts'

const job: JobSpec = {
  id: 'seatbelt',
  repo: { owner: 'acme', name: 'widget', headSha: 'abcdef1234567' },
  trigger: 'pr_review',
  trustTier: 'untrusted',
  prompt: 'Review this change.',
  backend: 'claude',
  allowedOutputs: ['post_review'],
  limits: { timeoutSec: 60 },
}

const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

it('checks Seatbelt with the rules of a real job, not with open ones', () => {
  const profiles: string[] = []
  const probeExec = (command: string, args: string[]) => command === 'sandbox-exec' && profiles.push(args[args.indexOf('-p') + 1]!) > 0
  for (const requested of ['auto', 'seatbelt'] as const)
    expect(detectSandboxBackend({ requested, platform: 'darwin', probeExec })).toEqual({ _tag: 'Ok', value: 'seatbelt' })
  expect(profiles).toHaveLength(2)
  for (const profile of profiles)
    expect(profile).toContain('(deny file-read*)')
})

/** A real job in a real sandbox, next to files that it must not reach. */
async function startJob() {
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'pulld-seatbelt-')))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('HOME', home)
  await mkdir(join(home, '.ssh'))
  await writeFile(join(home, '.ssh/id_ed25519'), 'private key')
  await writeFile(join(home, 'notes.txt'), 'private notes')

  const prepared = await prepareJobSandbox({ job, profile: DEFAULT_DAEMON_PROFILE, sandboxBackend: 'seatbelt', requireSandbox: true })
  if (prepared._tag === 'Err')
    throw new Error(prepared.error.message)
  cleanups.push(prepared.value.cleanup)
  const { paths } = prepared.value
  await writeFile(join(paths.workspaceDir, 'code.ts'), 'export const a = 1\n')
  const run = (command: string, args: string[] = [], input = '') => {
    const wrapped = paths.wrapCommand!(command, args, { HOME: home, PATH: process.env.PATH ?? '' })
    const result = spawnSync(wrapped.command, wrapped.args, { cwd: paths.workspaceDir, env: wrapped.env, input, encoding: 'utf8', timeout: 20_000 })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  return { home, paths, run }
}

describe.skipIf(process.platform !== 'darwin')('a job on a real Mac', () => {
  it('starts the programs that a review needs', async () => {
    const { run } = await startJob()
    expect(run('/usr/bin/true')).toMatchObject({ status: 0 })
    expect(run('/bin/sh', ['-c', 'echo shell'])).toEqual({ status: 0, stdout: 'shell\n', stderr: '' })
    expect(run(realpathSync(process.execPath), ['-p', '"node"'])).toMatchObject({ status: 0, stdout: 'node\n' })
  })

  it('reads the change, and nothing else of yours', async () => {
    const { home, paths, run } = await startJob()
    expect(run('/bin/cat', [join(paths.workspaceDir, 'code.ts')])).toMatchObject({ status: 0, stdout: 'export const a = 1\n' })
    for (const path of [join(home, 'notes.txt'), join(home, '.ssh/id_ed25519')])
      expect(run('/bin/cat', [path]), path).toMatchObject({ status: 1, stdout: '' })
    for (const path of [home, '/Users', join(homedir(), 'Library/Keychains')])
      expect(run('/bin/ls', [path]), path).toMatchObject({ status: 1, stdout: '' })
  })

  it('cannot open the login Keychain', async () => {
    const { run } = await startJob()
    expect(run('/usr/bin/security', ['find-generic-password', '-s', 'pulldemon-test-entry', '-w'])).toMatchObject({ status: 44, stdout: '' })
  })

  it('writes only inside the job', async () => {
    const { home, paths, run } = await startJob()
    const write = (path: string) => run('/bin/sh', ['-c', 'echo changed > "$1"', 'sh', path]).status
    expect(write(join(paths.sessionDir!, 'own.txt'))).toBe(0)
    expect(write(join(home, 'notes.txt'))).not.toBe(0)
    expect(write(paths.guardScriptPath!)).not.toBe(0)
    expect(await readFile(join(home, 'notes.txt'), 'utf8')).toBe('private notes')
  })

  it('gives Claude Code a temporary folder that it can write to', async () => {
    const { run } = await startJob()
    const { status, stdout } = run('/bin/sh', ['-c', 'mkdir "$CLAUDE_CODE_TMPDIR/claude-501" && printf %s "$CLAUDE_CODE_TMPDIR"'])
    expect(status).toBe(0)
    expect(existsSync(join(stdout, 'claude-501'))).toBe(true)
  })

  it('runs the path guard, and refuses a file outside the change', async () => {
    const { home, paths, run } = await startJob()
    const guard = (path: string) => run(realpathSync(process.execPath), [paths.guardScriptPath!], JSON.stringify({ tool_name: 'Read', tool_input: { file_path: path } })).status
    expect(guard(join(paths.workspaceDir, 'code.ts'))).toBe(0)
    expect(guard(join(home, 'notes.txt'))).toBe(2)
  })

  it('lets doctor say that the sandbox is ready', async () => {
    const doctor = await runDoctor({ env: process.env })
    expect(doctor.checks.find(check => check.id === 'sandbox')).toMatchObject({ status: 'pass' })
  })
})
