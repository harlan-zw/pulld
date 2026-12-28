import { existsSync, realpathSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildReadOnlyBwrapCommand,
  extractAuthorLogin,
  probeBwrapAvailable,
  runBoundedProcess,
  runOutdatedDepsCheck,
} from '../src/process-runner.ts'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate())
      return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

describe('process-runner', () => {
  it('kills the entire detached process group on timeout including grandchildren and SIGTERM-ignoring processes', async () => {
    const pidFile = join(tmpdir(), `pulld-proc-group-${process.pid}-${Date.now()}.pid`)
    const script = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => {});
      const grand = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
      setInterval(() => {}, 1000);
    `

    let grandchildPid: number | undefined
    try {
      await expect(runBoundedProcess({
        command: process.execPath,
        args: ['-e', script],
        cwd: process.cwd(),
        timeoutMs: 250,
        killGraceMs: 120,
      })).rejects.toThrow(/timed out/i)

      const rawPid = await readFile(pidFile, 'utf8').catch(() => '')
      grandchildPid = Number(rawPid.trim())
      expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true)

      const reaped = await waitUntil(() => !isPidAlive(grandchildPid!), 2_000)
      expect(reaped).toBe(true)
    }
    finally {
      if (grandchildPid && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL')
        }
        catch {
          // Process already exited.
        }
      }
      await rm(pidFile, { force: true }).catch(() => {})
    }
  })

  it('aborts running processes cleanly via AbortSignal and kills process group', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120)
    try {
      await expect(runBoundedProcess({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: process.cwd(),
        signal: controller.signal,
        killGraceMs: 100,
      })).rejects.toThrow(/aborted/i)
    }
    finally {
      clearTimeout(timer)
    }
  })

  it('runs outdated deps check inside read-only bwrap when available, disables scripts, and omits GH_TOKEN', async () => {
    const captured: Array<{ command: string, args: readonly string[], env?: Record<string, string> }> = []
    const res = await runOutdatedDepsCheck({
      workspaceDir: '/tmp/workspace',
      bwrapAvailable: true,
      env: {
        PATH: '/usr/bin:/bin',
        GH_TOKEN: 'ghp_must_never_leak_1234567890',
        CUSTOM_SECRET: 'secret_value',
      },
      fileExists: p => p.endsWith('pnpm-lock.yaml'),
      exec: async (req) => {
        captured.push(req)
        return {
          exitCode: 1,
          stdout: JSON.stringify({ yaml: { current: '2.8.0', latest: '2.9.1' } }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value).toEqual({ yaml: { current: '2.8.0', latest: '2.9.1' } })

    expect(captured).toHaveLength(1)
    expect(captured[0]?.command).toMatch(/(?:^|\/)bwrap$/)
    expect(captured[0]?.args).toContain('--ro-bind')
    expect(captured[0]?.args).toContain('pnpm')
    expect(captured[0]?.args).toContain('outdated')
    expect(captured[0]?.env?.GH_TOKEN).toBeUndefined()
    expect(captured[0]?.env?.CUSTOM_SECRET).toBeUndefined()
    expect(captured[0]?.env?.npm_config_ignore_scripts).toBe('true')
    expect(captured[0]?.env?.PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe('false')
    expect(captured[0]?.env?.HOME).toBe('/tmp/pulld-tool-home')

    const nonBwrap = buildReadOnlyBwrapCommand('npm', ['outdated'], '/tmp/workspace', false)
    expect(nonBwrap).toEqual({ command: 'npm', args: ['outdated'] })

    // Narrow bwrap mounts NEVER bind '/' or host $HOME
    const hostHome = resolve(homedir())
    const narrowed = buildReadOnlyBwrapCommand('node', ['-v'], '/tmp/workspace', true, ['/tmp/pinned-script', hostHome, '/'])
    expect(narrowed.command).toMatch(/(?:^|\/)bwrap$/)
    for (let i = 0; i < narrowed.args.length; i++) {
      if (narrowed.args[i] === '--ro-bind') {
        expect(narrowed.args[i + 1]).not.toBe('/')
        expect(narrowed.args[i + 1]).not.toBe(hostHome)
      }
    }
    expect(narrowed.args).toContain('/tmp/workspace')
    expect(narrowed.args).toContain('/tmp/pinned-script')
    if (existsSync('/etc/resolv.conf')) {
      const resolvedResolv = realpathSync('/etc/resolv.conf')
      if (!resolvedResolv.startsWith('/etc/'))
        expect(narrowed.args).toContain(resolvedResolv)
    }

    const bwrapAvailable = await probeBwrapAvailable()
    expect(typeof bwrapAvailable).toBe('boolean')
  })

  it('extracts author logins consistently from strings, objects, and unknown values', () => {
    expect(extractAuthorLogin('harlan-zw')).toBe('harlan-zw')
    expect(extractAuthorLogin({ login: 'pulld[bot]' })).toBe('pulld[bot]')
    expect(extractAuthorLogin({ name: 'missing-login' })).toBe('')
    expect(extractAuthorLogin(null)).toBe('')
    expect(extractAuthorLogin(42)).toBe('')
  })
})
