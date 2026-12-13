import type { JsonObject, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const TRUSTED_REPO_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'GLOSSARY.md',
  'COPY.md',
  'VISION.md',
  'REVIEW.md',
  '.pulld.yaml',
] as const

const TRUSTED_RULE_SET = new Set<string>(TRUSTED_REPO_RULE_FILES)

const AGENT_CONFIG_DIR_NAMES = new Set([
  '.claude',
  '.codex',
  '.opencode',
  '.gemini',
])

const BUILD_ARTIFACT_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.nuxt',
  '.output',
  'target',
])

const STRIPPED_EXACT_FILES = new Set([
  '.gitmodules',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.env',
])

export const MAX_SNAPSHOT_FILE_BYTES = 1 * 1024 * 1024

export const STRIPPED_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.wasm',
  '.glb',
  '.gltf',
  '.blend',
  '.fbx',
  '.obj',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.node',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
])

const MAX_REPORTED_STRIPPED_ENTRIES_PER_DIR = 128

export interface BuildSnapshotOptions {
  workspaceDir: string
  baseRef?: string
  baseRefIsLiteralBranch?: boolean
  baseSha?: string
  headSha?: string
  contextJson?: JsonObject
  extraFiles?: Readonly<Record<string, string>>
  maxBytes?: number
  maxFileBytes?: number
}

const SAFE_EXTRA_FILE_NAME_PATTERN = /^[\w.-]+$/

export interface BuiltSnapshot {
  archive: Buffer
  includedFiles: number
  strippedFiles: string[]
  bytes: number
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function isStrippedDirectoryName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.git' || AGENT_CONFIG_DIR_NAMES.has(lower) || BUILD_ARTIFACT_DIR_NAMES.has(lower)
}

function isStrippedFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (STRIPPED_EXACT_FILES.has(lower) || lower.startsWith('.env.'))
    return true
  const dot = lower.lastIndexOf('.')
  if (dot > 0 && STRIPPED_BINARY_EXTENSIONS.has(lower.slice(dot)))
    return true
  return false
}

const DRIZZLE_MIGRATION_SNAPSHOT_PATTERN = /(?:^|\/)migrations\/(?:[^/]+\/snapshot\.json|meta\/[^/]+_snapshot\.json)$/i

export function isStrippedSnapshotPath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (normalized.length === 0)
    return false
  if (DRIZZLE_MIGRATION_SNAPSHOT_PATTERN.test(normalized))
    return true
  const segments = normalized.split('/')
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (isStrippedDirectoryName(segment))
      return true
    if (i === segments.length - 1 && isStrippedFileName(segment))
      return true
  }
  return false
}

async function collectStrippedDirectoryPaths(
  workspaceRoot: string,
  dirPath: string,
  relPath: string,
  out: string[],
  remaining: { count: number },
): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => null)
  if (!entries || entries.length === 0) {
    out.push(`${relPath}/`)
    return
  }
  let recordedAny = false
  for (const entry of entries) {
    if (remaining.count <= 0)
      break
    const full = join(dirPath, entry.name)
    const childRel = toPosixPath(relative(workspaceRoot, full))
    const info = await lstat(full).catch(() => null)
    if (!info)
      continue
    if (info.isSymbolicLink() || info.isFile()) {
      out.push(childRel)
      remaining.count--
      recordedAny = true
    }
    else if (info.isDirectory()) {
      await collectStrippedDirectoryPaths(workspaceRoot, full, childRel, out, remaining)
      recordedAny = true
    }
  }
  if (!recordedAny)
    out.push(`${relPath}/`)
}

function isValidGitRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 256 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref) && !ref.includes('..')
}

async function resolveGitRef(
  workspaceDir: string,
  baseRef: string,
  literalBranchName = false,
): Promise<Result<string, TaskFailure>> {
  if (!isValidGitRef(baseRef))
    return err({ _tag: 'Configuration', message: `Invalid baseRef for trusted rules: ${baseRef}.` })
  const candidates = literalBranchName
    ? [`refs/remotes/origin/${baseRef}`, `refs/heads/${baseRef}`]
    : baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
      ? [baseRef]
      : [baseRef, `origin/${baseRef}`]
  for (const candidate of candidates) {
    const resolved = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: workspaceDir,
      maxBuffer: 64 * 1024,
    }).then(() => candidate, () => null)
    if (resolved)
      return ok(resolved)
  }
  return err<TaskFailure>({
    _tag: 'Configuration',
    message: `Cannot resolve baseRef "${baseRef}" in workspace.`,
  })
}

async function readGitBlobsBatch(
  workspaceDir: string,
  oids: readonly string[],
): Promise<Result<Map<string, Buffer>, TaskFailure>> {
  if (oids.length === 0)
    return ok(new Map())
  return new Promise((resolvePromise) => {
    const child = spawn('git', ['cat-file', '--batch'], {
      cwd: workspaceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    const finish = (result: Result<Map<string, Buffer>, TaskFailure>): void => {
      if (settled)
        return
      settled = true
      resolvePromise(result)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.on('error', (error: unknown) => {
      finish(err({
        _tag: 'Permanent',
        message: `Failed to read git blobs for snapshot: ${error instanceof Error ? error.message : String(error)}.`,
      }))
    })
    child.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
        finish(err({
          _tag: 'Permanent',
          message: `git cat-file --batch failed: ${stderr || `exit code ${String(code)}`}.`,
        }))
        return
      }
      const raw = Buffer.concat(stdoutChunks)
      const blobs = new Map<string, Buffer>()
      let offset = 0
      while (offset < raw.length) {
        const nlIdx = raw.indexOf(0x0A, offset)
        if (nlIdx === -1)
          break
        const header = raw.subarray(offset, nlIdx).toString('utf8').trim()
        offset = nlIdx + 1
        const parts = header.split(' ')
        const oid = parts[0] ?? ''
        const kind = parts[1] ?? ''
        if (!oid || kind === 'missing')
          continue
        const size = Number.parseInt(parts[2] ?? '', 10)
        if (!Number.isSafeInteger(size) || size < 0 || offset + size > raw.length) {
          finish(err({
            _tag: 'Permanent',
            message: `Invalid git cat-file --batch header for ${oid}.`,
          }))
          return
        }
        blobs.set(oid, raw.subarray(offset, offset + size))
        offset += size + 1
      }
      finish(ok(blobs))
    })

    child.stdin.end(`${oids.join('\n')}\n`)
  })
}

async function readTrustedGitFile(workspaceDir: string, baseRef: string, repoPath: string): Promise<Buffer | null> {
  return execFileAsync('git', ['show', `${baseRef}:${repoPath}`], {
    cwd: workspaceDir,
    encoding: 'buffer',
    maxBuffer: 4 * 1024 * 1024,
  }).then(result => Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout), () => null)
}

export async function buildStrippedSnapshot(options: BuildSnapshotOptions): Promise<Result<BuiltSnapshot, TaskFailure>> {
  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_BYTES
  const maxFileBytes = options.maxFileBytes ?? MAX_SNAPSHOT_FILE_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SNAPSHOT_BYTES) {
    return err({
      _tag: 'Configuration',
      message: `maxBytes must be an integer between 1 and ${MAX_SNAPSHOT_BYTES}.`,
    })
  }

  const workspaceRoot = resolve(options.workspaceDir)
  const rootStat = await stat(workspaceRoot).then(ok, () => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Workspace directory does not exist: ${workspaceRoot}.`,
  }))
  if (rootStat._tag === 'Err')
    return rootStat
  if (!rootStat.value.isDirectory())
    return err({ _tag: 'Configuration', message: `Workspace path is not a directory: ${workspaceRoot}.` })

  const rawBaseSha = options.baseSha?.trim()
  const rawBaseRef = options.baseRef?.trim()
  let baseRef: string | undefined
  if (rawBaseSha !== undefined && rawBaseSha.length > 0) {
    const verifiedSha = /^[0-9a-f]{40}$/i.test(rawBaseSha)
      ? await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${rawBaseSha}^{commit}`], {
          cwd: workspaceRoot,
          maxBuffer: 64 * 1024,
        }).then(() => rawBaseSha, () => null)
      : null
    if (verifiedSha !== null) {
      baseRef = verifiedSha
    }
    else if (rawBaseRef === undefined || rawBaseRef.length === 0) {
      return err({
        _tag: 'Configuration',
        message: `Cannot resolve baseSha "${rawBaseSha}" in workspace.`,
      })
    }
  }
  if (baseRef === undefined && rawBaseRef !== undefined && rawBaseRef.length > 0) {
    const verified = await resolveGitRef(workspaceRoot, rawBaseRef, options.baseRefIsLiteralBranch === true)
    if (verified._tag === 'Err')
      return verified
    baseRef = verified.value
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'pulld-snapshot-'))
  const stagingDir = join(tempRoot, 'staging')
  const archivePath = join(tempRoot, 'snapshot.tar.gz')

  try {
    await mkdir(stagingDir, { recursive: true })

    let includedFiles = 0
    const strippedFiles: string[] = []
    const seenUntrustedRules = new Set<string>()
    const useTrustedBaseRules = baseRef !== undefined && baseRef.length > 0

    const walk = async (currentDir: string): Promise<void> => {
      const entries = await readdir(currentDir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name)
        const relPath = toPosixPath(relative(workspaceRoot, fullPath))
        const info = await lstat(fullPath)

        // Hard-strip every symlink: never follow or pack symlinks into the snapshot.
        if (info.isSymbolicLink()) {
          strippedFiles.push(relPath)
          continue
        }

        if (info.isDirectory()) {
          const lowerName = entry.name.toLowerCase()
          if (lowerName === '.git') {
            strippedFiles.push(`${relPath}/`)
            const gitChildren = await readdir(fullPath).catch(() => [])
            for (const child of gitChildren) {
              if (child === 'hooks' || child === 'config')
                strippedFiles.push(`${relPath}/${child}`)
            }
            continue
          }
          if (AGENT_CONFIG_DIR_NAMES.has(lowerName)) {
            await collectStrippedDirectoryPaths(
              workspaceRoot,
              fullPath,
              relPath,
              strippedFiles,
              { count: MAX_REPORTED_STRIPPED_ENTRIES_PER_DIR },
            )
            continue
          }
          if (BUILD_ARTIFACT_DIR_NAMES.has(lowerName)) {
            strippedFiles.push(`${relPath}/`)
            continue
          }
          await walk(fullPath)
          continue
        }

        if (!info.isFile())
          continue

        if (isStrippedFileName(entry.name) || DRIZZLE_MIGRATION_SNAPSHOT_PATTERN.test(relPath) || info.size > maxFileBytes) {
          strippedFiles.push(relPath)
          continue
        }

        // When baseRef is supplied, never trust root-level repo rule files from the PR working tree.
        if (useTrustedBaseRules && TRUSTED_RULE_SET.has(relPath)) {
          seenUntrustedRules.add(relPath)
          continue
        }

        const destPath = join(stagingDir, relPath)
        await mkdir(dirname(destPath), { recursive: true })
        await copyFile(fullPath, destPath)
        includedFiles++
      }
    }

    let pinnedHeadCommit: string | undefined
    const rawHeadSha = options.headSha?.trim()
    if (rawHeadSha !== undefined && /^[0-9a-f]{40}$/i.test(rawHeadSha)) {
      const [currentHeadSha, resolvedHeadSha] = await Promise.all([
        execFileAsync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
          cwd: workspaceRoot,
          maxBuffer: 64 * 1024,
        }).then(r => r.stdout.trim().toLowerCase(), () => null),
        execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${rawHeadSha}^{commit}`], {
          cwd: workspaceRoot,
          maxBuffer: 64 * 1024,
        }).then(r => r.stdout.trim().toLowerCase(), () => null),
      ])
      if (resolvedHeadSha !== null && resolvedHeadSha !== currentHeadSha)
        pinnedHeadCommit = resolvedHeadSha
    }

    if (pinnedHeadCommit !== undefined) {
      const treeRes = await execFileAsync('git', ['ls-tree', '-r', '-l', '-z', pinnedHeadCommit], {
        cwd: workspaceRoot,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }).then(r => ok(r.stdout), (error: unknown) => err<TaskFailure>({
        _tag: 'Permanent',
        message: `Failed to list tracked files at headSha ${pinnedHeadCommit.slice(0, 7)}: ${error instanceof Error ? error.message : String(error)}.`,
      }))
      if (treeRes._tag === 'Err')
        return treeRes

      const filesToExport: Array<{ relPath: string, oid: string, mode: string, size: number }> = []
      const seenStrippedDirs = new Set<string>()
      for (const record of treeRes.value.split('\0')) {
        const tabIdx = record.indexOf('\t')
        if (tabIdx === -1)
          continue
        const relPath = toPosixPath(record.slice(tabIdx + 1)).replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
        if (!relPath || relPath.split('/').includes('..'))
          continue
        const meta = record.slice(0, tabIdx).trim().split(/\s+/)
        const mode = meta[0] ?? ''
        const objType = meta[1] ?? ''
        const oid = meta[2] ?? ''
        const size = Number.parseInt(meta[3] ?? '', 10)

        if (mode === '120000') {
          strippedFiles.push(relPath)
          continue
        }
        if (objType !== 'blob' || (mode !== '100644' && mode !== '100755') || !oid)
          continue
        if (isStrippedSnapshotPath(relPath) || (Number.isSafeInteger(size) && size > maxFileBytes)) {
          const firstSeg = relPath.split('/')[0] ?? ''
          if (BUILD_ARTIFACT_DIR_NAMES.has(firstSeg.toLowerCase())) {
            const dirMarker = `${firstSeg}/`
            if (!seenStrippedDirs.has(dirMarker)) {
              seenStrippedDirs.add(dirMarker)
              strippedFiles.push(dirMarker)
            }
          }
          else {
            strippedFiles.push(relPath)
          }
          continue
        }
        if (useTrustedBaseRules && TRUSTED_RULE_SET.has(relPath)) {
          seenUntrustedRules.add(relPath)
          continue
        }
        filesToExport.push({
          relPath,
          oid,
          mode,
          size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
        })
      }

      const MAX_BLOB_BATCH_BYTES = 4 * 1024 * 1024
      let batch: typeof filesToExport = []
      let batchBytes = 0
      const flushBatch = async (): Promise<Result<void, TaskFailure>> => {
        if (batch.length === 0)
          return ok(undefined)
        const uniqueOids = [...new Set(batch.map(f => f.oid))]
        const blobsRes = await readGitBlobsBatch(workspaceRoot, uniqueOids)
        if (blobsRes._tag === 'Err')
          return blobsRes
        for (const { relPath, oid, mode } of batch) {
          const content = blobsRes.value.get(oid)
          if (!content || content.byteLength > maxFileBytes) {
            strippedFiles.push(relPath)
            continue
          }
          const destPath = join(stagingDir, relPath)
          await mkdir(dirname(destPath), { recursive: true })
          await writeFile(destPath, content)
          if (mode === '100755')
            await chmod(destPath, 0o755)
          includedFiles++
        }
        batch = []
        batchBytes = 0
        return ok(undefined)
      }

      for (const item of filesToExport) {
        if (batch.length > 0 && batchBytes + item.size > MAX_BLOB_BATCH_BYTES) {
          const flushed = await flushBatch()
          if (flushed._tag === 'Err')
            return flushed
        }
        batch.push(item)
        batchBytes += item.size
      }
      const finalFlushed = await flushBatch()
      if (finalFlushed._tag === 'Err')
        return finalFlushed
    }
    else {
      await walk(workspaceRoot)
    }

    if (baseRef) {
      for (const rulePath of TRUSTED_REPO_RULE_FILES) {
        const trustedContent = await readTrustedGitFile(workspaceRoot, baseRef, rulePath)
        if (trustedContent !== null) {
          const destPath = join(stagingDir, rulePath)
          await mkdir(dirname(destPath), { recursive: true })
          await writeFile(destPath, trustedContent)
          includedFiles++
        }
        else if (seenUntrustedRules.has(rulePath)) {
          strippedFiles.push(rulePath)
        }
      }
    }

    if (options.contextJson !== undefined) {
      await writeFile(join(stagingDir, '.pulld-context.json'), JSON.stringify(options.contextJson, null, 2), 'utf8')
      includedFiles++
    }

    if (options.extraFiles !== undefined) {
      for (const [name, content] of Object.entries(options.extraFiles)) {
        if (!SAFE_EXTRA_FILE_NAME_PATTERN.test(name) || name === '.' || name === '..') {
          return err({
            _tag: 'Configuration',
            message: `Invalid extraFiles filename: "${name}". Must be a root-level filename without path separators.`,
          })
        }
        await writeFile(join(stagingDir, name), content, 'utf8')
        includedFiles++
      }
    }

    const packed = await execFileAsync('tar', ['-czf', archivePath, '-C', stagingDir, '.'], {
      maxBuffer: 1024 * 1024,
    }).then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
      _tag: 'Permanent',
      message: `Failed to pack stripped snapshot archive: ${error instanceof Error ? error.message : String(error)}.`,
    }))
    if (packed._tag === 'Err')
      return packed

    const archive = await readFile(archivePath)
    if (archive.byteLength > maxBytes) {
      return err({
        _tag: 'Capacity',
        message: `Stripped snapshot size (${archive.byteLength} bytes) exceeds limit (${maxBytes} bytes).`,
      })
    }

    return ok({
      archive,
      includedFiles,
      strippedFiles,
      bytes: archive.byteLength,
    })
  }
  finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup of temp snapshot staging directory.
    })
  }
}
