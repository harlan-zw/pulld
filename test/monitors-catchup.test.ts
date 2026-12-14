import type { ServiceExecFn, ServiceFs } from '../src/service.ts'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatMonitorsCatchupTextOutput,
  runMonitorsCatchup,
  validateMonitorWorkflowFilename,
} from '../src/monitors-catchup.ts'

function createMemoryFs(initial: Record<string, string> = {}): {
  fs: ServiceFs
  files: Map<string, { content: string, mode: number }>
} {
  const files = new Map<string, { content: string, mode: number }>()
  for (const [k, v] of Object.entries(initial))
    files.set(k, { content: v, mode: 0o644 })

  const fs: ServiceFs = {
    exists: p => files.has(p),
    mkdir: async () => {},
    readFile: async (p) => {
      const entry = files.get(p)
      if (!entry)
        throw new Error(`ENOENT: ${p}`)
      return entry.content
    },
    writeFile: async (p, content, options) => {
      files.set(p, { content, mode: options?.mode ?? 0o644 })
    },
    chmod: async (p, mode) => {
      const entry = files.get(p)
      if (entry)
        entry.mode = mode
    },
    rm: async (p) => {
      files.delete(p)
    },
  }
  return { fs, files }
}

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('safe laptop wake catch-up (pulld monitors run)', () => {
  it('strictly validates repository slugs and workflow filenames against traversal and flag injection', async () => {
    expect(validateMonitorWorkflowFilename('pulld-automations.yml')._tag).toBe('Ok')
    expect(validateMonitorWorkflowFilename('nightly.yaml')._tag).toBe('Ok')
    expect(validateMonitorWorkflowFilename('../evil.yml')._tag).toBe('Err')
    expect(validateMonitorWorkflowFilename('.github/workflows/ci.yml')._tag).toBe('Err')
    expect(validateMonitorWorkflowFilename('--repo.yml')._tag).toBe('Err')
    expect(validateMonitorWorkflowFilename('run.sh')._tag).toBe('Err')
    expect(validateMonitorWorkflowFilename('a;rm -rf /.yml')._tag).toBe('Err')

    const { fs } = createMemoryFs()
    const badRepo = await runMonitorsCatchup({
      repos: ['not-a-valid-repo'],
      dryRun: true,
      fs,
    })
    expect(badRepo._tag).toBe('Err')

    const badWorkflow = await runMonitorsCatchup({
      repos: ['alice/app'],
      workflow: '../../evil.yml',
      dryRun: true,
      fs,
    })
    expect(badWorkflow._tag).toBe('Err')
  })

  it('reads monitors.yaml, dispatches ONLY due entries via gh workflow run, skips recent ones, and honors --force and --dry-run', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
    const sixHoursAgo = new Date(nowMs - 6 * 3_600_000).toISOString()
    const thirtyHoursAgo = new Date(nowMs - 30 * 3_600_000).toISOString()

    const { fs, files } = createMemoryFs({
      '/home/alice/.config/pulld/monitors.yaml': [
        'repos:',
        '  - repo: alice/fresh-repo',
        '    workflow: pulld-automations.yml',
        '    intervalHours: 24',
        '  - repo: alice/due-repo',
        '    workflow: nightly.yaml',
        '    intervalHours: 24',
      ].join('\n'),
      '/home/alice/.local/state/pulld/monitors-catchup.json': JSON.stringify({
        version: 1,
        entries: {
          'alice/fresh-repo:pulld-automations.yml': { lastDispatchedAt: sixHoursAgo },
          'alice/due-repo:nightly.yaml': { lastDispatchedAt: thirtyHoursAgo },
        },
      }),
    })

    const calls: Array<{ cmd: string, args: readonly string[] }> = []
    const mockExec: ServiceExecFn = async (cmd, args) => {
      calls.push({ cmd, args: [...args] })
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    // Dry-run makes zero gh calls and leaves state untouched
    const dryRes = await runMonitorsCatchup({
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      dryRun: true,
      fs,
      exec: mockExec,
      now: () => nowMs,
    })
    expect(dryRes._tag).toBe('Ok')
    if (dryRes._tag !== 'Ok')
      return
    expect(calls).toEqual([])
    expect(dryRes.value.dispatchedCount).toBe(1)
    expect(dryRes.value.skippedCount).toBe(1)
    expect(dryRes.value.entries.find(e => e.repo === 'alice/fresh-repo')?.status).toBe('skipped')
    expect(dryRes.value.entries.find(e => e.repo === 'alice/due-repo')?.status).toBe('would_dispatch')

    // Apply mode dispatches ONLY the due entry via `gh workflow run`
    const applyRes = await runMonitorsCatchup({
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      fs,
      exec: mockExec,
      now: () => nowMs,
    })
    expect(applyRes._tag).toBe('Ok')
    if (applyRes._tag !== 'Ok')
      return
    expect(applyRes.value.ok).toBe(true)
    expect(calls).toEqual([
      { cmd: 'gh', args: ['workflow', 'run', 'nightly.yaml', '--repo', 'alice/due-repo'] },
    ])
    expect(files.get('/home/alice/.local/state/pulld/monitors-catchup.json')?.mode).toBe(0o600)
    const updatedState = JSON.parse(files.get('/home/alice/.local/state/pulld/monitors-catchup.json')!.content) as {
      entries: Record<string, { lastDispatchedAt: string }>
    }
    expect(updatedState.entries['alice/due-repo:nightly.yaml']?.lastDispatchedAt).toBe('2026-12-14T12:00:00.000Z')
    expect(updatedState.entries['alice/fresh-repo:pulld-automations.yml']?.lastDispatchedAt).toBe(sixHoursAgo)

    // --force dispatches even recently run entries
    calls.length = 0
    const forceRes = await runMonitorsCatchup({
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      force: true,
      fs,
      exec: mockExec,
      now: () => nowMs,
    })
    expect(forceRes._tag).toBe('Ok')
    if (forceRes._tag === 'Ok')
      expect(forceRes.value.dispatchedCount).toBe(2)
    expect(calls).toEqual([
      { cmd: 'gh', args: ['workflow', 'run', 'pulld-automations.yml', '--repo', 'alice/fresh-repo'] },
      { cmd: 'gh', args: ['workflow', 'run', 'nightly.yaml', '--repo', 'alice/due-repo'] },
    ])

    expect(formatMonitorsCatchupTextOutput(applyRes.value)).toContain('alice/due-repo')
  })

  it('persists 0o600 state on disk and keeps failed entries un-updated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-monitors-disk-'))
    tempDirs.push(dir)
    const statePath = join(dir, 'state', 'monitors-catchup.json')
    const nowMs = Date.parse('2026-12-14T15:00:00.000Z')

    const res = await runMonitorsCatchup({
      repos: ['alice/ok-repo', 'alice/fail-repo'],
      statePath,
      now: () => nowMs,
      exec: async (_cmd, args) => {
        if (args.includes('alice/fail-repo'))
          return { exitCode: 1, stdout: '', stderr: 'HTTP 404 Not Found' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return
    expect(res.value.ok).toBe(false)
    expect(res.value.dispatchedCount).toBe(1)
    expect(res.value.failedCount).toBe(1)

    const st = await stat(statePath)
    expect(st.mode & 0o777).toBe(0o600)
    const saved = JSON.parse(await readFile(statePath, 'utf8')) as { entries: Record<string, { lastDispatchedAt: string }> }
    expect(saved.entries['alice/ok-repo:pulld-automations.yml']?.lastDispatchedAt).toBe('2026-12-14T15:00:00.000Z')
    expect(saved.entries['alice/fail-repo:pulld-automations.yml']).toBeUndefined()
  })
})
