import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildVerifyInvocation, ensureVerifyDependencies } from '../src/action/verify.ts'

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
      expect(calls[0]!.file).toBe('bwrap')
      expect(calls[0]!.args).toContain('--unshare-pid')
      expect(calls[0]!.args).toContain(join(dir, '.git'))
      const bindIdx = calls[0]!.args.indexOf('--bind')
      const gitRoIdx = calls[0]!.args.lastIndexOf('--ro-bind')
      expect(gitRoIdx).toBeGreaterThan(bindIdx)
      expect(calls[0]!.args).toContain('pnpm install --frozen-lockfile')
      expect(calls[1]!.file).toBe('bwrap')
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
      expect(calls[0]!.file).toBe('bwrap')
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

  it('re-binds .git read-only in buildVerifyInvocation when present', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-verify-git-'))
    try {
      await mkdir(join(dir, '.git'))
      const inv = buildVerifyInvocation('pnpm test', dir, true)
      expect(inv.command).toBe('bwrap')
      const bindIdx = inv.args.indexOf('--bind')
      const gitRoIdx = inv.args.lastIndexOf('--ro-bind')
      expect(gitRoIdx).toBeGreaterThan(bindIdx)
      expect(inv.args[gitRoIdx + 1]).toBe(join(dir, '.git'))
      expect(inv.args[gitRoIdx + 2]).toBe(join(dir, '.git'))
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
