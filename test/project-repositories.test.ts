import type { AgentDriver } from '../src/drivers/index.ts'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultVerifyPatch } from '../src/action/verify.ts'
import { runAutomationScript } from '../src/automation.ts'
import { createDefaultDrivers } from '../src/drivers/index.ts'
import { machinePath, withMachinePrograms } from '../src/machine-program.ts'
import { probeBwrapAvailable } from '../src/process-runner.ts'
import { projectGitEnv } from '../src/project-git.ts'

const execFileAsync = promisify(execFile)
const hasBwrap = await probeBwrapAvailable()
function git(cwd: string, ...args: string[]) {
  return execFileAsync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], { cwd }).then(({ stdout }) => stdout.trim())
}

let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-repositories-')))
  // A package manager puts folders of this project first.
  vi.stubEnv('PATH', (process.env.PATH ?? '').split(delimiter).filter(folder => isAbsolute(folder) && !folder.includes('node_modules')).join(delimiter))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function repository(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  await git(dir, 'init', '-q', '-b', 'main')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-qm', 'first')
  return dir
}

describe.each([['with Bubblewrap', true], ['without Bubblewrap', false]] as const)('a check command, %s', (_, bwrapAvailable) => {
  const check = (workspaceDir: string, verifyCommand: string) => defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: 'diff --git a/added.txt b/added.txt\nnew file mode 100644\n--- /dev/null\n+++ b/added.txt\n@@ -0,0 +1 @@\n+added\n' },
    verifyCommand,
    workspaceDir,
    bwrapAvailable,
  })

  it.skipIf(bwrapAvailable && !hasBwrap)('can keep a repository of its own from one round to the next', async () => {
    const project = await repository('project', { 'app.txt': 'one\n', '.gitignore': 'fixtures\n' })
    const commit = 'git -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m next'
    expect(await check(project, `git init -q fixtures/demo && cd fixtures/demo && ${commit}`)).toMatchObject({ passed: true })
    expect(await check(project, `cd fixtures/demo && ${commit} && git rev-list --count HEAD`)).toMatchObject({ passed: true, output: '2' })
    expect(await check(project, 'rm -rf fixtures/demo && git init -q fixtures/demo && echo again')).toMatchObject({ passed: true, output: 'again' })
  })

  // macOS refuses such a name.
  it.skipIf(process.platform === 'darwin' || (bwrapAvailable && !hasBwrap))('keeps a submodule in a folder with a name that is not UTF-8', async () => {
    const library = await repository('library', { 'lib.txt': 'one\n' })
    const project = await repository('project', { 'app.txt': 'one\n' })
    await execFileAsync('sh', ['-c', 'd=$(printf "caf\\351"); git -c protocol.file.allow=always submodule --quiet add --name lib "$1" "$d" && git -c user.name=x -c user.email=x@example.com commit -qm "add lib"', 'sh', library], { cwd: project })
    expect(await check(project, 'd=$(printf "caf\\351"); git -C "$d" rev-parse HEAD > /dev/null && cat "$d/lib.txt"')).toMatchObject({ passed: true, output: 'one' })
    const { stdout } = await execFileAsync('sh', ['-c', 'cat "$(printf "caf\\351")/.git"'], { cwd: project })
    expect(stdout).toMatch(/^gitdir: \.\.\/\.git\/modules\/lib/)
  })
})

describe('the programs of the machine', () => {
  it('come from folders that exist', async () => {
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'project'))
    await symlink(join(root, 'project/later'), join(root, 'link'))
    expect(machinePath([join(root, 'gone'), join(root, 'bin'), join(root, 'link')].join(delimiter), join(root, 'project'))).toBe(join(root, 'bin'))
  })

  it('get only the environment that Git needs', () => {
    expect(projectGitEnv({
      PATH: '/usr/bin',
      HOME: '/home/ana',
      GITHUB_TOKEN: 'kept for a credential helper',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      INPUT_PROMPT: 'x',
      PULLD_POOL: 'x',
      OPENAI_API_KEY: 'x',
      UNSET: undefined,
    })).toEqual({ PATH: '/usr/bin', HOME: '/home/ana', GITHUB_TOKEN: 'kept for a credential helper', GIT_CONFIG_KEY_0: 'http.extraheader' })
  })
})

describe('a scheduled script', () => {
  it.each([['with Bubblewrap', true], ['without Bubblewrap', false]] as const)('finds the same programs as the check command, %s', async (_, bwrapAvailable) => {
    if (bwrapAvailable && !hasBwrap)
      return
    const project = await repository('project', {
      'own.ts': 'export default async (ctx: { log: (line: string) => void }) => {\n  ctx.log(process.env.PATH ?? "")\n  return null\n}\n',
      'node_modules/.bin/tool': '',
    })
    const own = `${project}/node_modules/.bin:${process.env.PATH}`
    vi.stubEnv('PATH', own)
    const lines: string[] = []
    const result = await withMachinePrograms(project, () => runAutomationScript({ scriptPath: 'own.ts', workspaceDir: project, repository: 'acme/app', headSha: 'abc1234', bwrapAvailable, log: line => lines.push(line) }))
    expect(result).toMatchObject({ _tag: 'Ok' })
    expect(lines).toEqual([own])
  })
})

describe('the check of an agent program', () => {
  it.each<AgentDriver['id']>(['codex', 'agy', 'opencode'])('starts in a folder of Pulldemon, not in the project: %s', async (id) => {
    const bin = join(root, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, id), `#!/bin/sh\npwd > "${root}/folder"\necho 1.0.0\n`)
    await chmod(join(bin, id), 0o755)
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root }
    const status = await createDefaultDrivers({ env }).find(driver => driver.id === id)!.probe()
    expect(status.ready).toBe(true)
    expect((await readFile(join(root, 'folder'), 'utf8')).trim()).toBe(join(root, '.cache/pulldemon/start'))
  })
})
