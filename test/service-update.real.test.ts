import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startFakeRelay } from './fixtures/fake-relay.ts'

/*
 * A person installs Pulldemon, sets up the background service, updates Pulldemon and restarts. The package
 * managers and systemd are real. It writes the real service of this user, so it runs only on a throwaway
 * machine: .github/workflows/service.yml. A stand-in answers for the relay.
 */
const enabled = process.env.PULLD_TEST_SERVICE === 'throwaway-machine' && process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux'
const run = promisify(execFile)
const settings = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
const unit = join(settings, 'systemd/user/pulld-daemon.service')
const managers = process.env.PACKAGE_MANAGER === 'pnpm' ? ['pnpm@10', 'pnpm@11', 'pnpm@12'] : ['npm']
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

/** Two versions of this package. Each one writes its version into `log` when the service starts it. */
async function packVersions(root: string, log: string) {
  execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', root])
  const packed = readdirSync(root).find(name => name.endsWith('.tgz'))!
  return Promise.all(['1.0.1', '1.0.2'].map(async (version) => {
    const folder = join(root, version)
    await mkdir(folder)
    execFileSync('tar', ['-xzf', join(root, packed), '-C', folder])
    const manifest = join(folder, 'package/package.json')
    await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')) as object, version }))
    const program = join(folder, 'package/bin/pulld.mjs')
    await writeFile(program, (await readFile(program, 'utf8')).replace('void runCliMain()', `if (process.argv[2] === 'start')\n  appendFileSync(${JSON.stringify(log)}, '${version}\\n')\nvoid runCliMain()`).replace('import ', 'import { appendFileSync } from \'node:fs\'\nimport '))
    execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', folder], { cwd: join(folder, 'package') })
    return join(folder, `pulldemon-${version}.tgz`)
  }))
}

describe.runIf(enabled)('a background service after an update of Pulldemon', () => {
  it.each(managers)('starts the new version with %s', async (manager) => {
    const root = await mkdtemp(join(tmpdir(), 'pulld-update-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const log = join(root, 'started.log')
    const relay = await startFakeRelay()
    cleanups.push(async () => relay.close())
    await mkdir(join(settings, 'pulld'), { recursive: true })
    await writeFile(join(settings, 'pulld/daemon.env'), `PULLD_RELAY_URL=${relay.url}\nPULLD_DAEMON_TOKEN=made-up-token-0123456789-0123456789\nOPENAI_API_KEY=sk-made-up\n`, { mode: 0o600 })
    const [first, second] = await packVersions(root, log)
    const home = join(root, 'packages')
    await mkdir(join(home, 'bin'), { recursive: true })
    const env = { ...process.env, PNPM_HOME: home, PATH: [home, join(home, 'bin'), process.env.PATH].join(delimiter) }
    if (manager !== 'npm')
      execFileSync('npm', ['install', '--silent', '--no-audit', '--no-fund', '--prefix', join(root, 'manager'), manager])
    const pnpm = ['pnpm.mjs', 'pnpm.cjs'].map(name => join(root, 'manager/node_modules/pnpm/bin', name)).find(existsSync)
    const install = (file: string) => manager === 'npm'
      ? run('npm', ['install', '--silent', '--global', '--prefix', home, file], { env })
      : run(process.execPath, [pnpm!, 'add', '--global', '--ignore-scripts', file], { env })
    const pulldemon = (...args: string[]) => run('pulldemon', args, { env, cwd: homedir() }).then(
      ({ stdout, stderr }) => ({ code: 0, text: stdout + stderr }),
      (error: { code: number, stdout: string, stderr: string }) => ({ code: error.code, text: error.stdout + error.stderr }),
    )
    const started = async () => [...new Set((await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean))]

    await install(first!)
    cleanups.push(() => pulldemon('service', 'uninstall'))
    expect(await pulldemon('service', 'install')).toMatchObject({ code: 0 })
    await vi.waitFor(async () => expect(await started()).toEqual(['1.0.1']), 20_000)
    const program = /^ExecStart=\S+ (\S+pulld\.mjs) start /m.exec(await readFile(unit, 'utf8'))![1]!
    const real = realpathSync(program)

    await install(second!)
    if (pnpm)
      await run(process.execPath, [pnpm, 'store', 'prune'], { env })
    await writeFile(log, '')
    expect((await pulldemon('service', 'restart')).text).toBe('Restarted: systemctl --user restart --no-block pulld-daemon.service\nThe service is running.\n')
    await vi.waitFor(async () => expect((await started()).at(-1)).toBe('1.0.2'), 20_000)
    expect((await pulldemon('service', 'status')).text).not.toContain('The background service starts')

    // An older version of Pulldemon wrote the real file. npm keeps it in one place, and pnpm does not.
    if (manager === 'npm') {
      expect(real).toBe(join(realpathSync(home), 'lib/node_modules/pulldemon/bin/pulld.mjs'))
      return
    }
    await writeFile(unit, (await readFile(unit, 'utf8')).replace(program, real))
    expect((await pulldemon('service', 'status')).text)
      .toMatch(/The background service starts .* That file (?:is gone|belongs to one version)[\s\S]*\n {2}pulldemon service install --force\n/)
    expect(await pulldemon('service', 'install', '--force')).toMatchObject({ code: 0 })
    expect(await readFile(unit, 'utf8')).toContain(` ${program} start `)
    expect(dirname(program)).not.toBe(dirname(real))
  }, 240_000)
})
