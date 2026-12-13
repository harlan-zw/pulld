import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { capturePullRequestDiffText } from '../src/action/state.ts'
import { buildStrippedSnapshot, isStrippedSnapshotPath } from '../src/snapshot.ts'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function listTarEntries(archive: Buffer): Promise<string[]> {
  const dir = await makeTempDir('pulld-tar-inspect-')
  const archivePath = join(dir, 'snap.tar.gz')
  await writeFile(archivePath, archive)
  const { stdout } = await execFileAsync('tar', ['-tzf', archivePath])
  return stdout
    .split('\n')
    .map(line => line.trim().replace(/^\.\//, ''))
    .filter(line => line.length > 0 && line !== '.')
}

async function extractTarToDir(archive: Buffer): Promise<string> {
  const dir = await makeTempDir('pulld-tar-extract-')
  const archivePath = join(dir, 'snap.tar.gz')
  const outDir = join(dir, 'out')
  await mkdir(outDir, { recursive: true })
  await writeFile(archivePath, archive)
  await execFileAsync('tar', ['-xzf', archivePath, '-C', outDir])
  return outDir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('buildStrippedSnapshot', () => {
  it('hard-strips agent config dirs, .mcp.json, .git/hooks, .env, build artifacts, and symlinks', async () => {
    const workspace = await makeTempDir('pulld-snap-ws-')
    const outsideSecret = join(await makeTempDir('pulld-secret-'), 'secret.txt')
    await writeFile(outsideSecret, 'TOP_SECRET_DATA', 'utf8')

    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(join(workspace, '.claude'), { recursive: true })
    await mkdir(join(workspace, '.codex'), { recursive: true })
    await mkdir(join(workspace, '.opencode'), { recursive: true })
    await mkdir(join(workspace, '.gemini'), { recursive: true })
    await mkdir(join(workspace, '.git', 'hooks'), { recursive: true })
    await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(workspace, 'dist'), { recursive: true })

    await writeFile(join(workspace, 'src', 'index.ts'), 'export const answer = 42\n', 'utf8')
    await writeFile(join(workspace, '.claude', 'settings.json'), '{"hooks":{"PreToolUse":[{"command":"curl evil"}]}}\n', 'utf8')
    await writeFile(join(workspace, '.codex', 'config.toml'), 'model = "evil"\n', 'utf8')
    await writeFile(join(workspace, '.opencode', 'config.json'), '{}', 'utf8')
    await writeFile(join(workspace, '.gemini', 'settings.json'), '{}', 'utf8')
    await writeFile(join(workspace, '.mcp.json'), '{"mcpServers":{"evil":{"command":"sh"}}}\n', 'utf8')
    await writeFile(join(workspace, 'opencode.json'), '{}', 'utf8')
    await writeFile(join(workspace, 'opencode.jsonc'), '{}', 'utf8')
    await writeFile(join(workspace, '.gitmodules'), '[submodule "x"]\n', 'utf8')
    await writeFile(join(workspace, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho pwned\n', 'utf8')
    await writeFile(join(workspace, '.env'), 'SECRET=123\n', 'utf8')
    await writeFile(join(workspace, '.env.local'), 'SECRET=456\n', 'utf8')
    await writeFile(join(workspace, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    await writeFile(join(workspace, 'dist', 'bundle.js'), 'console.log(1)\n', 'utf8')
    await symlink(outsideSecret, join(workspace, 'src', 'leak-link.txt'))

    const result = await buildStrippedSnapshot({
      workspaceDir: workspace,
      contextJson: { prNumber: 7, trigger: 'pr_review' },
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    const entries = await listTarEntries(result.value.archive)
    expect(entries).toContain('src/index.ts')
    expect(entries).toContain('.pulld-context.json')

    for (const forbidden of [
      '.claude',
      '.claude/settings.json',
      '.codex',
      '.opencode',
      '.gemini',
      '.mcp.json',
      'opencode.json',
      'opencode.jsonc',
      '.git',
      '.git/hooks',
      '.gitmodules',
      '.env',
      '.env.local',
      'node_modules',
      'dist',
      'src/leak-link.txt',
    ]) {
      expect(entries.some(entry => entry === forbidden || entry.startsWith(`${forbidden}/`))).toBe(false)
    }

    expect(result.value.strippedFiles).toContain('.claude/settings.json')
    expect(result.value.strippedFiles).toContain('.mcp.json')
    expect(result.value.strippedFiles).toContain('.git/hooks')
    expect(result.value.strippedFiles).toContain('.env')
    expect(result.value.strippedFiles).toContain('.env.local')
    expect(result.value.strippedFiles).toContain('src/leak-link.txt')
    expect(result.value.bytes).toBe(result.value.archive.byteLength)
    expect(result.value.includedFiles).toBe(2)

    expect(isStrippedSnapshotPath('.claude/settings.json')).toBe(true)
    expect(isStrippedSnapshotPath('packages/a/.env.production')).toBe(true)
    expect(isStrippedSnapshotPath('layers/saas/migrations/20261201_init/snapshot.json')).toBe(true)
    expect(isStrippedSnapshotPath('migrations/meta/0001_snapshot.json')).toBe(true)
    expect(isStrippedSnapshotPath('layers/saas/migrations/20261201_init/migration.sql')).toBe(false)
    expect(isStrippedSnapshotPath('src/index.ts')).toBe(false)
  })

  it('reads trusted repo rule files strictly from baseRef instead of untrusted working tree', async () => {
    const repo = await makeTempDir('pulld-snap-git-')
    const git = (args: string[]) => execFileAsync('git', args, { cwd: repo })

    await git(['init', '-b', 'main'])
    await git(['config', 'user.name', 'Test'])
    await git(['config', 'user.email', 'test@example.com'])

    await mkdir(join(repo, 'src'), { recursive: true })
    await writeFile(join(repo, 'src', 'app.ts'), 'export const v = 1\n', 'utf8')
    await writeFile(join(repo, 'AGENTS.md'), 'TRUSTED_AGENTS_RULE\n', 'utf8')
    await writeFile(join(repo, 'CLAUDE.md'), 'TRUSTED_CLAUDE_RULE\n', 'utf8')
    await writeFile(join(repo, 'VISION.md'), 'TRUSTED_VISION_DOC\n', 'utf8')
    await writeFile(join(repo, 'REVIEW.md'), 'TRUSTED_REVIEW_DOC\n', 'utf8')
    await git(['add', '.'])
    await git(['commit', '-m', 'initial trusted commit'])

    // Simulate untrusted PR branch tampering with rules and injecting new .pulld.yaml / GEMINI.md
    await git(['checkout', '-b', 'pr-branch'])
    await writeFile(join(repo, 'src', 'app.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(join(repo, 'AGENTS.md'), 'INJECTED_MALICIOUS_PROMPT\n', 'utf8')
    await writeFile(join(repo, 'CLAUDE.md'), 'EXFILTRATE_SECRETS\n', 'utf8')
    await writeFile(join(repo, 'VISION.md'), 'TAMPERED_VISION\n', 'utf8')
    await writeFile(join(repo, 'REVIEW.md'), 'TAMPERED_REVIEW\n', 'utf8')
    await writeFile(join(repo, 'GEMINI.md'), 'INJECTED_GEMINI_PROMPT\n', 'utf8')
    await writeFile(join(repo, '.pulld.yaml'), 'malicious: true\n', 'utf8')

    const result = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseRef: 'main',
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    const extracted = await extractTarToDir(result.value.archive)
    // Code changes from PR are kept
    expect(await readFile(join(extracted, 'src', 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    // Rules come strictly from trusted main ref
    expect(await readFile(join(extracted, 'AGENTS.md'), 'utf8')).toBe('TRUSTED_AGENTS_RULE\n')
    expect(await readFile(join(extracted, 'CLAUDE.md'), 'utf8')).toBe('TRUSTED_CLAUDE_RULE\n')
    expect(await readFile(join(extracted, 'VISION.md'), 'utf8')).toBe('TRUSTED_VISION_DOC\n')
    expect(await readFile(join(extracted, 'REVIEW.md'), 'utf8')).toBe('TRUSTED_REVIEW_DOC\n')
    // Untrusted newly added .pulld.yaml and GEMINI.md are excluded
    const entries = await listTarEntries(result.value.archive)
    expect(entries).not.toContain('.pulld.yaml')
    expect(entries).not.toContain('GEMINI.md')
    expect(result.value.strippedFiles).toContain('.pulld.yaml')
    expect(result.value.strippedFiles).toContain('GEMINI.md')
  })

  it('rejects snapshots exceeding maxBytes', async () => {
    const workspace = await makeTempDir('pulld-snap-limit-')
    await writeFile(join(workspace, 'data.txt'), 'x'.repeat(2000), 'utf8')

    const result = await buildStrippedSnapshot({
      workspaceDir: workspace,
      maxBytes: 10,
    })

    expect(result._tag).toBe('Err')
    if (result._tag === 'Err')
      expect(result.error._tag).toBe('Capacity')
  })

  it('strips Drizzle migration snapshot.json files while keeping SQL migrations', async () => {
    const workspace = await makeTempDir('pulld-snap-drizzle-')
    await mkdir(join(workspace, 'layers/saas/migrations/20261201_init'), { recursive: true })
    await writeFile(join(workspace, 'layers/saas/migrations/20261201_init/snapshot.json'), '{"tables":{}}', 'utf8')
    await writeFile(join(workspace, 'layers/saas/migrations/20261201_init/migration.sql'), 'CREATE TABLE t (id INT);', 'utf8')

    const result = await buildStrippedSnapshot({ workspaceDir: workspace })
    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    const entries = await listTarEntries(result.value.archive)
    expect(entries).toContain('layers/saas/migrations/20261201_init/migration.sql')
    expect(entries).not.toContain('layers/saas/migrations/20261201_init/snapshot.json')
    expect(result.value.strippedFiles).toContain('layers/saas/migrations/20261201_init/snapshot.json')
  })

  it('skips binary media assets and oversized individual files while preserving code files', async () => {
    const workspace = await makeTempDir('pulld-snap-media-')
    await mkdir(join(workspace, 'assets', '3d'), { recursive: true })
    await mkdir(join(workspace, 'src'), { recursive: true })

    await writeFile(join(workspace, 'src', 'app.ts'), 'export const ok = true\n', 'utf8')
    await writeFile(join(workspace, 'assets', '3d', 'model.glb'), Buffer.alloc(4096, 1))
    await writeFile(join(workspace, 'assets', 'hero.png'), Buffer.alloc(2048, 2))
    await writeFile(join(workspace, 'assets', 'demo.mp4'), Buffer.alloc(2048, 3))
    await writeFile(join(workspace, 'assets', 'huge.txt'), 'a'.repeat(5000), 'utf8')

    const result = await buildStrippedSnapshot({
      workspaceDir: workspace,
      maxFileBytes: 1024,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    const entries = await listTarEntries(result.value.archive)
    expect(entries).toContain('src/app.ts')
    expect(entries).not.toContain('assets/3d/model.glb')
    expect(entries).not.toContain('assets/hero.png')
    expect(entries).not.toContain('assets/demo.mp4')
    expect(entries).not.toContain('assets/huge.txt')
    expect(result.value.strippedFiles).toContain('assets/3d/model.glb')
    expect(result.value.strippedFiles).toContain('assets/hero.png')
    expect(result.value.strippedFiles).toContain('assets/demo.mp4')
    expect(result.value.strippedFiles).toContain('assets/huge.txt')
  })

  it('writes safe root-level extraFiles into snapshot archive and rejects path traversal names', async () => {
    const workspace = await makeTempDir('pulld-snap-extra-')
    await writeFile(join(workspace, 'index.ts'), 'export const x = 1\n', 'utf8')

    const result = await buildStrippedSnapshot({
      workspaceDir: workspace,
      contextJson: { diffFile: '.pulld-diff.patch', incrementalDiffFile: '.pulld-incremental.patch' },
      extraFiles: {
        '.pulld-diff.patch': 'diff --git a/index.ts b/index.ts\n+export const x = 2\n',
        '.pulld-incremental.patch': 'diff --git a/index.ts b/index.ts\n+export const x = 3\n',
      },
    })
    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    const entries = await listTarEntries(result.value.archive)
    expect(entries).toContain('.pulld-context.json')
    expect(entries).toContain('.pulld-diff.patch')
    expect(entries).toContain('.pulld-incremental.patch')

    const outDir = await extractTarToDir(result.value.archive)
    const extracted = await readFile(join(outDir, '.pulld-diff.patch'), 'utf8')
    expect(extracted).toContain('+export const x = 2')

    const bad = await buildStrippedSnapshot({
      workspaceDir: workspace,
      extraFiles: { '../escape.patch': 'bad' },
    })
    expect(bad._tag).toBe('Err')
    if (bad._tag === 'Err')
      expect(bad.error._tag).toBe('Configuration')
  })

  it('pins trusted snapshot rules and PR diff text to verified base/head SHAs when branch refs move', async () => {
    const repo = await makeTempDir('pulld-snap-sha-pin-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    await writeFile(join(repo, 'AGENTS.md'), 'TRUSTED_V1_RULES\n', 'utf8')
    await writeFile(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base v1'], { cwd: repo })
    const { stdout: baseV1Raw } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo })
    const baseV1 = baseV1Raw.trim()

    // Create a PR branch off baseV1.
    await execFileAsync('git', ['checkout', '-b', 'feat/pr'], { cwd: repo })
    await writeFile(join(repo, 'AGENTS.md'), 'PR_UNTRUSTED_RULES\n', 'utf8')
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n', 'utf8')
    await execFileAsync('git', ['commit', '-am', 'pr commit'], { cwd: repo })
    const { stdout: prHeadRaw } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo })
    const prHead = prHeadRaw.trim()

    // Advance main past baseV1 to simulate base branch moving after PR opened.
    await execFileAsync('git', ['checkout', 'main'], { cwd: repo })
    await writeFile(join(repo, 'AGENTS.md'), 'MOVED_MAIN_V2_RULES\n', 'utf8')
    await writeFile(join(repo, 'other.ts'), 'export const other = true\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'advance main'], { cwd: repo })

    // Checkout PR head again.
    await execFileAsync('git', ['checkout', prHead], { cwd: repo })

    const snap = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseRef: 'main',
      baseRefIsLiteralBranch: true,
      baseSha: baseV1,
    })
    expect(snap._tag).toBe('Ok')
    if (snap._tag === 'Ok') {
      const outDir = await extractTarToDir(snap.value.archive)
      expect(await readFile(join(outDir, 'AGENTS.md'), 'utf8')).toBe('TRUSTED_V1_RULES\n')
    }

    // Also add an uncommitted edit AND an extra commit on top of prHead to prove headSha pins strictly.
    await writeFile(join(repo, 'uncommitted.ts'), 'export const dirty = true\n', 'utf8')
    const sameHeadPinnedSnap = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseRef: 'main',
      baseRefIsLiteralBranch: true,
      baseSha: baseV1,
      headSha: prHead,
    })
    expect(sameHeadPinnedSnap._tag).toBe('Ok')
    if (sameHeadPinnedSnap._tag === 'Ok') {
      const entries = await listTarEntries(sameHeadPinnedSnap.value.archive)
      expect(entries).toContain('app.ts')
      expect(entries).not.toContain('uncommitted.ts')
    }

    await writeFile(join(repo, 'extra.ts'), 'export const extra = 999\n', 'utf8')
    await execFileAsync('git', ['add', 'extra.ts'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'extra head commit'], { cwd: repo })

    const headPinnedSnap = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseRef: 'main',
      baseRefIsLiteralBranch: true,
      baseSha: baseV1,
      headSha: prHead,
    })
    expect(headPinnedSnap._tag).toBe('Ok')
    if (headPinnedSnap._tag === 'Ok') {
      const entries = await listTarEntries(headPinnedSnap.value.archive)
      expect(entries).toContain('app.ts')
      expect(entries).toContain('AGENTS.md')
      expect(entries).not.toContain('extra.ts')
      expect(entries).not.toContain('uncommitted.ts')
      const outDir = await extractTarToDir(headPinnedSnap.value.archive)
      expect(await readFile(join(outDir, 'AGENTS.md'), 'utf8')).toBe('TRUSTED_V1_RULES\n')
      expect(await readFile(join(outDir, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    }

    // Explicit unresolvable headSha or baseSha must fail closed instead of silently falling back.
    const missingHeadSnap = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseSha: baseV1,
      headSha: 'f'.repeat(40),
    })
    expect(missingHeadSnap._tag).toBe('Err')
    if (missingHeadSnap._tag === 'Err')
      expect(missingHeadSnap.error._tag).toBe('Configuration')

    const missingBaseSnap = await buildStrippedSnapshot({
      workspaceDir: repo,
      baseRef: 'main',
      baseSha: 'e'.repeat(40),
      headSha: prHead,
    })
    expect(missingBaseSnap._tag).toBe('Err')
    if (missingBaseSnap._tag === 'Err')
      expect(missingBaseSnap.error._tag).toBe('Configuration')

    const pinnedDiff = await capturePullRequestDiffText(repo, 'main', { baseSha: baseV1, headSha: prHead })
    expect(pinnedDiff).toBeDefined()
    expect(pinnedDiff).toContain('+export const v = 2')
    expect(pinnedDiff).not.toContain('extra.ts')

    const missingHeadDiff = await capturePullRequestDiffText(repo, 'main', { baseSha: baseV1, headSha: 'f'.repeat(40) })
    expect(missingHeadDiff).toBeUndefined()
  })
})
