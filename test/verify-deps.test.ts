import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureVerifyDependencies } from '../src/action/verify.ts'

describe('ensureVerifyDependencies', () => {
  it('skips installation when node_modules already exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await mkdir(join(dir, 'node_modules'))
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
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

  it('skips installation when no JavaScript lockfile exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      let called = 0
      const res = await ensureVerifyDependencies(dir, {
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

  it('runs pnpm install --frozen-lockfile with sanitized env and falls back to --ignore-scripts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      const calls: Array<{ file: string, args: readonly string[], env: Record<string, string> }> = []
      const res = await ensureVerifyDependencies(dir, {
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
      expect(calls[0]!.file).toBe('pnpm')
      expect(calls[0]!.args).toEqual(['install', '--frozen-lockfile'])
      expect(calls[1]!.args).toEqual(['install', '--frozen-lockfile', '--ignore-scripts'])
      expect(calls[0]!.env.GITHUB_TOKEN).toBeUndefined()
      expect(calls[0]!.env.SENTRY_READ_TOKEN).toBeUndefined()
      expect(calls[0]!.env.INPUT_TOOL_SECRETS).toBeUndefined()
      expect(calls[0]!.env.PATH).toBe('/usr/bin')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs npm ci when package-lock.json exists without pnpm-lock.yaml', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-deps-'))
    try {
      await writeFile(join(dir, 'package-lock.json'), '{}\n')
      const calls: Array<{ file: string, args: readonly string[] }> = []
      const res = await ensureVerifyDependencies(dir, {
        exec: async (file, args) => {
          calls.push({ file, args })
          return { stdout: '', stderr: '' }
        },
      })
      expect(res).toEqual({ _tag: 'Ok', value: true })
      expect(calls).toEqual([{ file: 'npm', args: ['ci'] }])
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
})
