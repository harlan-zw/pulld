import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { BUILTIN_REVIEW_POLICIES, evaluateMergeRiskFloor } from '../src/presets/index.ts'
import { isProtectedPath } from '../src/profile.ts'
import { buildStrippedSnapshot, isReviewInstructionPath, isStrippedSnapshotPath } from '../src/snapshot.ts'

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
    expect(result.value.ruleFiles.sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'VISION.md'])
    expect(result.value.strippedFiles).toContain('.pulld.yaml')
    expect(result.value.strippedFiles).toContain('GEMINI.md')
  })

  describe('files that an agent loads by itself', () => {
    /** Commits `base` on main, removes the paths in `removed`, then writes `head`. */
    async function snapshotOf({ base, removed = [], head, baseRef }: { base: Record<string, string | { link: string }>, removed?: string[], head: Record<string, string>, baseRef?: string }) {
      const repo = await makeTempDir('pulld-snap-instructions-')
      const git = (...args: string[]) => execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
      const write = async (files: Record<string, string | { link: string }>) => {
        for (const [path, content] of Object.entries(files)) {
          await mkdir(dirname(join(repo, path)), { recursive: true })
          await (typeof content === 'string' ? writeFile(join(repo, path), content, 'utf8') : symlink(content.link, join(repo, path)))
        }
      }
      await git('init', '-b', 'main')
      await write(base)
      await git('add', '-A')
      await git('commit', '-m', 'chore: start')
      for (const path of removed)
        await rm(join(repo, path), { recursive: true })
      await write(head)
      const result = await buildStrippedSnapshot({ workspaceDir: repo, ...(baseRef ? { baseRef } : {}) })
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      const extracted = await extractTarToDir(result.value.archive)
      // A Mac's disk ignores case, so reading `Agents.md` would find the base's own `AGENTS.md`. Compare exact names.
      const names = new Set(await readdir(extracted, { recursive: true }))
      const read = async (path: string) => names.has(path) ? await readFile(join(extracted, path), 'utf8') : undefined
      return { read, stripped: result.value.strippedFiles, rules: result.value.ruleFiles }
    }

    it('come from the base in every folder, and new ones are left out', async () => {
      const { read, stripped, rules } = await snapshotOf({
        base: {
          'AGENTS.md': 'base',
          'packages/a/AGENTS.md': 'base',
          'packages/a/index.ts': 'old',
          '.agents/skills/review/SKILL.md': 'base',
        },
        head: {
          'AGENTS.md': 'head',
          'AGENTS.override.md': 'head',
          'CLAUDE.local.md': 'head',
          'packages/a/AGENTS.md': 'head',
          'packages/a/AGENTS.override.md': 'head',
          'packages/a/index.ts': 'new',
          'packages/b/Claude.md': 'head',
          'packages/b/index.ts': 'new',
          '.agents/skills/review/SKILL.md': 'head',
          '.agents/skills/other/SKILL.md': 'head',
          '.agent/rules/review.md': 'head',
          '_agents/hooks.json': 'head',
          '_agent/rules/style.md': 'head',
          // In its own folder, because a Mac's disk treats this letter as the S of AGENTS.md.
          'packages/c/AGENT\u017F.md': 'head',
          'packages/b/AGENTS\u200B.md': 'head',
          'VI\u017FION.md': 'head',
          'GLO\u00DFARY.md': 'head',
        },
        baseRef: 'main',
      })
      for (const path of ['AGENTS.md', 'packages/a/AGENTS.md', '.agents/skills/review/SKILL.md'])
        expect(await read(path), path).toBe('base')
      for (const path of ['AGENTS.override.md', 'CLAUDE.local.md', 'packages/a/AGENTS.override.md', 'packages/b/Claude.md', '.agents/skills/other/SKILL.md', '.agent/rules/review.md', '_agents/hooks.json', '_agent/rules/style.md', 'packages/c/AGENT\u017F.md', 'packages/b/AGENTS\u200B.md', 'VI\u017FION.md', 'GLO\u00DFARY.md']) {
        expect(await read(path), path).toBeUndefined()
        expect(stripped).toContain(path)
      }
      expect(await read('packages/a/index.ts')).toBe('new')
      expect(await read('packages/b/index.ts')).toBe('new')
      expect(rules).toEqual(['AGENTS.md'])
    })

    it('keep only Markdown and the files of a skill, also from the base', async () => {
      const kept = ['.agents/rules/style.md', '.agents/skills/pdf/SKILL.md', '.agents/skills/pdf/run.sh', '.agents/skills/pdf/refs/mcp.json']
      const dropped = [
        '.agents/hooks.json',
        '.agents/plugins.txt',
        '.agents/plugins.json',
        '.agents/skills.txt',
        '.agents/skills/plugins.txt',
        '.agents/rules.json',
        '.agents/anything.new',
        '.agents/plugins/x/plugin.json',
        '.agents/skills/pdf/.agents/hooks.json',
        'packages/a/.agent/mcp_config.json',
        '_agents/plugins.txt',
      ]
      const base = Object.fromEntries([...kept, ...dropped, 'packages/a/index.ts'].map(path => [path, 'base']))
      for (const baseRef of ['main', undefined]) {
        const { read, stripped } = await snapshotOf({ base, head: { 'packages/a/index.ts': 'new' }, ...(baseRef ? { baseRef } : {}) })
        for (const path of kept)
          expect(await read(path), path).toBe('base')
        for (const path of dropped) {
          expect(await read(path), path).toBeUndefined()
          expect(stripped).toContain(path)
        }
      }
    })

    it('leave ordinary code alone in a nested folder with an underscore', async () => {
      const { read } = await snapshotOf({
        base: { 'app/_agents/chat.ts': 'old', 'app/_agent/notes.md': 'old' },
        head: { 'app/_agents/chat.ts': 'new', 'app/_agents/added.ts': 'new', 'app/_agent/notes.md': 'new' },
        baseRef: 'main',
      })
      for (const path of ['app/_agents/chat.ts', 'app/_agents/added.ts', 'app/_agent/notes.md'])
        expect(await read(path), path).toBe('new')
    })

    it('keep the executable bit of a base script', async () => {
      const repo = await makeTempDir('pulld-snap-mode-')
      const git = (...args: string[]) => execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
      await mkdir(join(repo, '.agents/skills/pdf'), { recursive: true })
      await writeFile(join(repo, '.agents/skills/pdf/run.sh'), '#!/bin/sh\n', { mode: 0o755 })
      await writeFile(join(repo, '.agents/skills/pdf/SKILL.md'), 'text')
      await git('init', '-b', 'main')
      await git('add', '-A')
      await git('commit', '-m', 'chore: start')
      const result = await buildStrippedSnapshot({ workspaceDir: repo, baseRef: 'main' })
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      const extracted = await extractTarToDir(result.value.archive)
      expect((await stat(join(extracted, '.agents/skills/pdf/run.sh'))).mode & 0o100).toBe(0o100)
      expect((await stat(join(extracted, '.agents/skills/pdf/SKILL.md'))).mode & 0o111).toBe(0)
    })

    it('do not bring back a folder that the change removed', async () => {
      const { read } = await snapshotOf({
        base: { 'gone/AGENTS.md': 'base', 'gone/index.ts': 'old' },
        removed: ['gone'],
        head: { 'src/index.ts': 'new' },
        baseRef: 'main',
      })
      expect(await read('gone/AGENTS.md')).toBeUndefined()
      expect(await read('src/index.ts')).toBe('new')
    })

    it('cannot stop the review when a file takes the place of their folder', async () => {
      const { read } = await snapshotOf({
        base: { 'code/AGENTS.md': 'base', 'code/deep/AGENTS.md': 'base' },
        removed: ['code'],
        head: { code: 'now a file' },
        baseRef: 'main',
      })
      expect(await read('code')).toBe('now a file')
    })

    it('cannot stop the review when a folder takes their name', async () => {
      const { read, stripped } = await snapshotOf({
        base: { 'AGENTS.md': 'base', 'REVIEW.md': 'base', '.pulld.yaml': 'base', 'code/AGENTS.md': 'base', 'code/index.ts': 'old' },
        removed: ['AGENTS.md', 'REVIEW.md', '.pulld.yaml', 'code/AGENTS.md'],
        head: { 'AGENTS.md/note.txt': 'head', 'REVIEW.md/note.txt': 'head', '.pulld.yaml/note.txt': 'head', 'code/AGENTS.md/note.txt': 'head', 'code/index.ts': 'new' },
        baseRef: 'main',
      })
      for (const path of ['AGENTS.md', 'REVIEW.md', '.pulld.yaml', 'code/AGENTS.md']) {
        expect(await read(path), path).toBe('base')
        expect(stripped).toContain(`${path}/`)
      }
      expect(await read('code/index.ts')).toBe('new')
    })

    it('are left out when the base has a link in their place', async () => {
      // A link holds only the path of another file, so it has no rules.
      const { read, rules } = await snapshotOf({
        base: { 'AGENTS.md': 'base', 'CLAUDE.md': { link: 'my rules.md' }, 'my rules.md': 'old' },
        head: { 'my rules.md': 'new' },
        baseRef: 'main',
      })
      expect(await read('CLAUDE.md')).toBeUndefined()
      expect(rules).toEqual(['AGENTS.md'])
    })

    it('stay as they are for a run without a base', async () => {
      const { read } = await snapshotOf({ base: { 'packages/a/AGENTS.md': 'base' }, head: { 'packages/a/AGENTS.md': 'head' } })
      expect(await read('packages/a/AGENTS.md')).toBe('head')
    })
  })

  it.each([
    'AGENTS.md',
    'AGENTS.override.md',
    'CLAUDE.md',
    'CLAUDE.local.md',
    'GEMINI.md',
    'packages/a/AGENTS.override.md',
    '.agents/skills/style/notes.md',
    '.agent/rules/style.md',
    '_agents/hooks.json',
    '_agent/workflows/style.md',
    'CONTEXT.md',
  ])('takes %s from the base', (path) => {
    expect(isReviewInstructionPath(path)).toBe(true)
  })

  it.each([
    'AGENTS.override.md',
    'CLAUDE.local.md',
    'packages/a/AGENTS.md',
    '.agents/notes.md',
    '.agent/notes.md',
    '_agents/hooks.json',
    '_agent/notes.md',
    '.claude/notes.md',
    '.codex/config.toml',
    '.opencode/agent/notes.md',
    '.gemini/notes.md',
    'opencode.json',
    'opencode.jsonc',
    '.mcp.json',
    '.cursor/rules/notes.md',
    '.cursorrules',
    '.windsurfrules',
    '.clinerules/notes.md',
    '.github/copilot-instructions.md',
    'packages/a/.cursor/rules/notes.mdc',
  ])('protects %s, so a change to it always gets a full review', (path) => {
    expect(isProtectedPath(path)).toBe(true)
    const floor = evaluateMergeRiskFloor([{ path, status: 'added', additions: 3, deletions: 0, previousFilename: null }], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk)
    expect(floor).toMatchObject({ isProseOnly: false, risk: { _tag: 'Sensitive' } })
  })

  it.each(['.hg/hgrc', 'packages/a/.HG/hgrc', '.svn/x', '.bzr/x', '.jj/repo/config.toml', '.sl/config'])('strips and protects %s, because it can start a program', (path) => {
    expect(isStrippedSnapshotPath(path)).toBe(true)
    expect(isProtectedPath(path)).toBe(true)
  })

  it.each(['app/_agents/chat.ts', 'docs/context.md', 'docs/agents-guide.md', 'src/agents/index.ts', 'packages/a/REVIEW.md', 'agent.md'])('leaves %s alone', (path) => {
    expect(isReviewInstructionPath(path)).toBe(false)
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

  it('strips repo-committed .pulld review artifacts before writing action-generated context and diffs', async () => {
    const workspace = await makeTempDir('pulld-snap-spoof-')
    await writeFile(join(workspace, 'index.ts'), 'export const x = 1\n', 'utf8')
    await writeFile(join(workspace, '.pulld-diff.patch'), 'FAKE_PR_DIFF\n', 'utf8')
    await writeFile(join(workspace, '.pulld-incremental.patch'), 'FAKE_PR_INCREMENTAL\n', 'utf8')
    await writeFile(join(workspace, '.pulld-context.json'), '{"spoofed":true}\n', 'utf8')

    // Without action-injected files, all three PR-committed artifacts are stripped completely.
    const strippedOnly = await buildStrippedSnapshot({ workspaceDir: workspace })
    expect(strippedOnly._tag).toBe('Ok')
    if (strippedOnly._tag === 'Ok') {
      const entries = await listTarEntries(strippedOnly.value.archive)
      expect(entries).toContain('index.ts')
      expect(entries).not.toContain('.pulld-diff.patch')
      expect(entries).not.toContain('.pulld-incremental.patch')
      expect(entries).not.toContain('.pulld-context.json')
      expect(strippedOnly.value.strippedFiles).toContain('.pulld-diff.patch')
      expect(strippedOnly.value.strippedFiles).toContain('.pulld-incremental.patch')
      expect(strippedOnly.value.strippedFiles).toContain('.pulld-context.json')
    }

    // With action-injected contextJson and extraFiles, only action-generated artifacts survive.
    const withAction = await buildStrippedSnapshot({
      workspaceDir: workspace,
      contextJson: { trusted: true },
      extraFiles: {
        '.pulld-diff.patch': 'TRUSTED_ACTION_DIFF\n',
      },
    })
    expect(withAction._tag).toBe('Ok')
    if (withAction._tag === 'Ok') {
      const entries = await listTarEntries(withAction.value.archive)
      expect(entries).toContain('.pulld-diff.patch')
      expect(entries).toContain('.pulld-context.json')
      expect(entries).not.toContain('.pulld-incremental.patch')
      const outDir = await extractTarToDir(withAction.value.archive)
      expect(await readFile(join(outDir, '.pulld-diff.patch'), 'utf8')).toBe('TRUSTED_ACTION_DIFF\n')
      expect(JSON.parse(await readFile(join(outDir, '.pulld-context.json'), 'utf8'))).toEqual({ trusted: true })
    }
  })
})
