import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

export type Severity = 'critical' | 'high' | 'medium'

export interface KnownBug {
  id: string
  severity: Severity
  says: string
}

export interface BenchCase {
  id: string
  repo: string
  pr: number
  mirror: string
  base: string
  head: string
  language: string
  bugs: KnownBug[]
}

const NEUTRAL_GIT = {
  GIT_AUTHOR_NAME: 'dev',
  GIT_AUTHOR_EMAIL: 'dev@example.invalid',
  GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'dev',
  GIT_COMMITTER_EMAIL: 'dev@example.invalid',
  GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
}

/** Runs git on one folder only. A GIT_DIR from the caller would point it at another repository. */
export function cleanGit(folder: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  return execFileSync('git', ['-C', folder, ...args], { env: { ...env, ...NEUTRAL_GIT }, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] })
}

export function loadCases(file = new URL('../cases.json', import.meta.url)): BenchCase[] {
  return JSON.parse(readFileSync(file, 'utf8')) as BenchCase[]
}

export function pickCase(cases: readonly BenchCase[], id: string): BenchCase {
  const found = cases.find(entry => entry.id === id)
  if (!found)
    throw new Error(`No case "${id}". Use one of: ${cases.map(entry => entry.id).join(', ')}.`)
  return found
}

const AGENT_SETTINGS = new Set(['.claude', '.codex', '.gemini', '.opencode', '.mcp.json', 'opencode.json', 'opencode.jsonc'])

/** Settings and skills from a stranger's repository can start programs or give themselves permissions. They count in every folder. */
export function removeAgentSettings(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (AGENT_SETTINGS.has(entry.name.toLowerCase()))
      rmSync(path, { recursive: true, force: true })
    else if (entry.isDirectory() && path !== join(folder, '.git'))
      removeAgentSettings(path)
  }
}

/**
 * Builds a checkout with two neutral commits: `main` is the base and `feature` is the head.
 * No agent provider sees the pull request title, its text, or any later commit.
 */
export async function prepareCase(entry: BenchCase, workDir: string): Promise<string> {
  const caseDir = join(workDir, 'cases', entry.id)
  const repo = join(caseDir, 'repo')
  if (existsSync(join(caseDir, 'ready')))
    return repo
  rmSync(caseDir, { recursive: true, force: true })
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => cleanGit(repo, ...args)
  git('init', '-q', '-b', 'main')
  for (const [label, sha] of [['base', entry.base], ['head', entry.head]] as const) {
    const response = await fetch(`https://codeload.github.com/${entry.mirror}/tar.gz/${sha}`)
    if (!response.ok)
      throw new Error(`Cannot download ${entry.mirror}@${sha}: HTTP ${response.status}.`)
    const archive = join(caseDir, `${label}.tgz`)
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()))
    for (const name of readdirSync(repo)) {
      if (name !== '.git')
        rmSync(join(repo, name), { recursive: true, force: true })
    }
    execFileSync('tar', ['-xzf', archive, '-C', repo, '--strip-components=1', '--no-same-owner'])
    removeAgentSettings(repo)
    if (label === 'head')
      git('checkout', '-q', '-b', 'feature')
    git('add', '-A', '-f')
    git('commit', '-q', '--allow-empty', '-m', label)
    rmSync(archive)
  }
  writeFileSync(join(caseDir, 'ready'), '')
  return repo
}
