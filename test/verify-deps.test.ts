import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildVerifyEnv, buildVerifyInvocation, ensureVerifyDependencies } from '../src/action/verify.ts'
import { buildReadOnlyBwrapCommand, runOutdatedDepsCheck } from '../src/process-runner.ts'

describe('ensureVerifyDependencies', () => {
  it('skips installation when pnpm completion marker already exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await mkdir(join(dir, 'node_modules'))
      await writeFile(join(dir, 'node_modules', '.modules.yaml'), 'hoistedDependencies: {}\n')
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        exec: async () => {
          called++
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: false })
      expect(called).toBe(0)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reinstalls when node_modules exists without completion marker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await mkdir(join(dir, 'node_modules'))
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        exec: async () => {
          called++
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: true })
      expect(called).toBe(1)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reinstalls when the lockfile changes between rounds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# v1\n')
      let called = 0
      const exec = async () => {
        called++
        await mkdir(join(dir, 'node_modules'), { recursive: true })
        await writeFile(join(dir, 'node_modules', '.modules.yaml'), 'hoistedDependencies: {}\n')
        return { stdout: '', stderr: '' }
      }
      expect(await ensureVerifyDependencies(dir, { bwrapAvailable: true, exec })).toEqual({ _tag: 'Ok', value: true })
      expect(await ensureVerifyDependencies(dir, { bwrapAvailable: true, exec })).toEqual({ _tag: 'Ok', value: false })
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# v2\n')
      expect(await ensureVerifyDependencies(dir, { bwrapAvailable: true, exec })).toEqual({ _tag: 'Ok', value: true })
      expect(called).toBe(2)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips installation when no JavaScript lockfile exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        exec: async () => {
          called++
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: false })
      expect(called).toBe(0)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs pnpm install inside Bubblewrap with read-only .git and sanitized env, falling back to --ignore-scripts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await mkdir(join(dir, '.git'))
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      const calls: Array<{ file: string, args: readonly string[], env: Record<string, string> }> = []
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        env: {
          PATH: '/usr/bin',
          GITHUB_TOKEN: 'ghs_secret',
          SENTRY_READ_TOKEN: 'sntry_secret',
          INPUT_TOOL_SECRETS: 'SENTRY_READ_TOKEN=abc',
        },
        exec: async (file, args, opts) => {
          calls.push({ file, args, env: opts.env })
          if (calls.length === 1)
            throw new Error('postinstall failed')
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: true })
      expect(calls).toHaveLength(2)
      expect(calls[0]!.file).toMatch(/(?:^|\/)bwrap$/)
      expect(calls[0]!.args).toContain('--unshare-pid')
      expect(calls[0]!.args).not.toContain('--unshare-net')
      expect(calls[0]!.args).toContain(join(dir, '.git'))
      const bindIdx = calls[0]!.args.indexOf('--bind')
      const gitRoIdx = calls[0]!.args.lastIndexOf('--ro-bind')
      expect(gitRoIdx).toBeGreaterThan(bindIdx)
      expect(calls[0]!.args).toContain('pnpm install --frozen-lockfile')
      expect(calls[1]!.file).toMatch(/(?:^|\/)bwrap$/)
      expect(calls[1]!.args).toContain('pnpm install --frozen-lockfile --ignore-scripts')
      expect(calls[0]!.env.GITHUB_TOKEN).toBeUndefined()
      expect(calls[0]!.env.SENTRY_READ_TOKEN).toBeUndefined()
      expect(calls[0]!.env.INPUT_TOOL_SECRETS).toBeUndefined()
      expect(calls[0]!.env.PATH).toBe('/usr/bin')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses lazy install when Bubblewrap is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: false,
        exec: async () => {
          called++
          return { stdout: '', stderr: '' }
        },
      })
      expect(res._tag).toBe('Err')
      if (res._tag === 'Err')
        expect(res.error).toContain('Bubblewrap')
      expect(called).toBe(0)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs npm ci inside Bubblewrap when package-lock.json exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'package-lock.json'), '{}\n')
      const calls: Array<{ file: string, args: readonly string[] }> = []
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        exec: async (file, args) => {
          calls.push({ file, args })
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: true })
      expect(calls[0]!.file).toMatch(/(?:^|\/)bwrap$/)
      expect(calls[0]!.args).toContain('npm ci')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns Err when both pnpm install attempts fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      const res = await ensureVerifyDependencies(dir, {
        bwrapAvailable: true,
        exec: async () => {
          throw new Error('offline registry')
        },
      })
      expect(res._tag).toBe('Err')
      if (res._tag === 'Err')
        expect(res.error).toContain('offline registry')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('re-binds .git read-only and unshares network by default in buildVerifyInvocation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-verify-git-'))
    try {
      await mkdir(join(dir, '.git'))
      const inv = buildVerifyInvocation('pnpm test', dir, true)
      expect(inv.command).toMatch(/(?:^|\/)bwrap$/)
      expect(inv.args).toContain('--unshare-net')
      const bindIdx = inv.args.indexOf('--bind')
      const gitRoIdx = inv.args.lastIndexOf('--ro-bind')
      expect(gitRoIdx).toBeGreaterThan(bindIdx)
      expect(inv.args[gitRoIdx + 1]).toBe(join(dir, '.git'))
      expect(inv.args[gitRoIdx + 2]).toBe(join(dir, '.git'))

      const netInv = buildVerifyInvocation('pnpm install', dir, true, { unshareNet: false })
      expect(netInv.args).not.toContain('--unshare-net')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('redirects XDG_RUNTIME_DIR and XDG_CONFIG_HOME to writable 0700 /tmp paths in isolated Bubblewrap', async () => {
    const env = buildVerifyEnv({
      PATH: '/usr/bin',
      XDG_RUNTIME_DIR: '/run/user/1001',
      XDG_CONFIG_HOME: '/home/runner/.config',
      TMP: '/var/tmp',
      TEMP: '/var/tmp',
    }, { isolated: true })
    expect(env.XDG_RUNTIME_DIR).toBe('/tmp/pulld-verify-runtime')
    expect(env.XDG_CONFIG_HOME).toBe('/tmp/pulld-verify-config')
    expect(env.TMP).toBe('/tmp')
    expect(env.TEMP).toBe('/tmp')

    const inv = buildVerifyInvocation('pnpm install --frozen-lockfile', '/tmp/ws', true)
    const permsIdx = inv.args.indexOf('--perms')
    expect(permsIdx).toBeGreaterThan(-1)
    expect(inv.args.slice(permsIdx, permsIdx + 4)).toEqual(['--perms', '0700', '--dir', '/tmp/pulld-verify-runtime'])

    const roInv = buildReadOnlyBwrapCommand('pnpm', ['outdated'], '/tmp/ws', true)
    const roPermsIdx = roInv.args.indexOf('--perms')
    expect(roPermsIdx).toBeGreaterThan(-1)
    expect(roInv.args.slice(roPermsIdx, roPermsIdx + 4)).toEqual(['--perms', '0700', '--dir', '/tmp/pulld-runtime'])

    let capturedEnv: Record<string, string> | undefined
    await runOutdatedDepsCheck({
      workspaceDir: '/tmp/ws',
      bwrapAvailable: true,
      fileExists: p => p.endsWith('pnpm-lock.yaml'),
      env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1001' },
      exec: async (req) => {
        capturedEnv = req.env
        return { exitCode: 0, stdout: '{}', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      },
    })
    expect(capturedEnv?.XDG_RUNTIME_DIR).toBe('/tmp/pulld-runtime')
    expect(capturedEnv?.XDG_STATE_HOME).toBe('/tmp/pulld-tool-state')
    expect(capturedEnv?.XDG_DATA_HOME).toBe('/tmp/pulld-tool-data')
  })
})
