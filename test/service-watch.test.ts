import type { ServiceExecFn, ServiceFs } from '../src/service.ts'
import { describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { renderSystemdService } from '../src/service.ts'

const UNIT = '/home/ana/.config/systemd/user/pulld-daemon.service'

/** Runs a service command. `readings` is what systemd says, one after another; the last one stays. */
async function run(args: string[], readings: [pid: number, state: string][], log = '', file = '') {
  const calls: string[] = []
  let waited = 0
  let next = 0
  const exec: ServiceExecFn = async (command, rest) => {
    const line = `${command} ${rest.join(' ')}`
    if (rest.includes('show')) {
      const [pid, state] = readings[Math.min(next++, readings.length - 1)]!
      return { exitCode: 0, stdout: rest.includes('--property=ExecMainPID') ? 'ExecMainPID=21\n' : `MainPID=${pid}\nActiveState=${state}\n`, stderr: '' }
    }
    calls.push(line)
    if (rest.includes('reset-failed'))
      return { exitCode: 1, stdout: '', stderr: 'Unit pulld-daemon.service not loaded.' }
    return { exitCode: 0, stdout: command === 'journalctl' ? log : '', stderr: '' }
  }
  const files: Record<string, string> = { '/usr/bin/bwrap': '', '/usr/local/bin/node': '', '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs': '', ...(args.includes('install') && !args.includes('--force') ? {} : { [UNIT]: file }) }
  let stdout = ''
  let stderr = ''
  const code = await runCli(['service', ...args], {
    env: { HOME: '/home/ana', PATH: '/usr/bin:/bin' },
    platform: 'linux',
    pulldBin: '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs',
    nodeBin: '/usr/local/bin/node',
    exec,
    wait: async ms => void (waited += ms),
    serviceFs: { exists: path => path in files, readFile: async path => files[path]!, writeFile: async () => {}, mkdir: async () => {}, chmod: async () => {}, rm: async () => {} } as ServiceFs,
    stdout: chunk => void (stdout += chunk),
    stderr: chunk => void (stderr += chunk),
  })
  return { code, stdout, stderr, calls, waited }
}

const runs = (pid: number): [number, string][] => Array.from({ length: 12 }, () => [pid, 'active'])

describe('a service command says what became of the service', () => {
  it.each([
    [['install'], [[0, 'inactive'], ...runs(20)]],
    [['install', '--force'], [[10, 'active'], [10, 'active'], [10, 'deactivating'], [0, 'inactive'], ...runs(20)]],
    [['restart'], [[10, 'active'], [10, 'deactivating'], ...runs(20)]],
  ] as [string[], [number, string][]][])('it runs: %j', async (args, readings) => {
    const { code, stdout, stderr, waited } = await run(args, readings)
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(stdout).toContain('The service is running.')
    expect(waited).toBeGreaterThanOrEqual(4000)
    expect(waited).toBeLessThan(8000)
  })

  it.each([
    [['install'], [[0, 'inactive'], [20, 'active'], [20, 'active'], [0, 'activating']]],
    [['install', '--force'], [[10, 'active'], [20, 'active'], [0, 'activating'], [0, 'activating'], [0, 'activating'], [21, 'active'], [0, 'activating']]],
    [['restart'], [[0, 'activating'], [20, 'active'], [0, 'failed']]],
  ] as [string[], [number, string][]][])('it did not stay up: %j', async (args, readings) => {
    const log = 'Bubblewrap is not there.\nBubblewrap is not there.\ntoken ghp_0123456789abcdefghijABCDEFGHIJ012345\nBubblewrap is not there.\n'
    const { code, stdout, stderr, calls } = await run(args, readings, log)
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' })
    expect(stderr).toMatch(/^The service did not stay up\. Its last words were:\n\n {2}Bubblewrap is not there\.\n {2}token \S+\n\nSee the whole log:\n {2}pulldemon service logs\n$/)
    expect(stderr).not.toContain('ghp_0123456789')
    // Only the program that ended, not the one before it.
    expect(calls.at(-1)).toMatch(/^journalctl .* _PID=21 /)
  })

  // systemd refuses more than five starts in ten seconds, also when the file is right now.
  it('a repaired service gets new tries', async () => {
    const { code, calls } = await run(['install', '--force'], [[0, 'failed'], ...runs(20)])
    expect(code).toBe(0)
    expect(calls.slice(0, 4)).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user reset-failed pulld-daemon.service',
      'systemctl --user enable --now --no-block pulld-daemon.service',
      'systemctl --user restart --no-block pulld-daemon.service',
    ])
  })

  it('a restart with the file of an older version names the repair', async () => {
    const file = renderSystemdService({ homeDir: '/home/ana', nodeBin: '/usr/local/bin/node', pulldBin: '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs', profilePath: '/home/ana/p.yaml' })
    const text = file._tag === 'Ok' ? file.value : ''
    const restart = (unit: string) => run(['restart'], [[10, 'active'], ...runs(20)], '', unit)
    expect(await restart(text)).toMatchObject({ code: 0, stderr: '' })
    expect(await restart(text.replace('KillMode=mixed\n', ''))).toMatchObject({
      code: 0,
      stderr: 'An older Pulldemon wrote the service file, so a restart ends a job that is running. Run this once: pulldemon service install --force\n',
    })
    // A person wrote this one.
    expect(await restart('[Service]\nExecStart=/usr/local/bin/pulldemon start\n')).toMatchObject({ code: 0, stderr: '' })
  })

  it('a job is still running', async () => {
    for (const args of [['install'], ['install', '--force'], ['restart'], ['uninstall']]) {
      const { code, stdout, calls } = await run(args, [[10, 'active'], [10, 'deactivating']])
      expect(code).toBe(0)
      expect(stdout).toContain('A job is still running. The service finishes it first, for 10 minutes at the longest.')
      // systemctl waits for the job, and our own limit for a command is shorter.
      expect(calls.filter(call => / (?:enable|restart|disable) .*pulld-daemon/.test(call)).every(call => call.includes(' --no-block '))).toBe(true)
      // After a reload without the file, systemd would end the job by its own shorter limit.
      if (args[0] === 'uninstall')
        expect(calls).not.toContain('systemctl --user daemon-reload')
    }
  })

  it('says nothing about a system that does not answer', async () => {
    const { code, stdout, waited } = await run(['install'], [[Number.NaN, '']])
    expect({ code, waited }).toEqual({ code: 0, waited: 0 })
    expect(stdout).not.toContain('running')
  })
})

it('the stop signal goes only to the daemon, so a job can finish', () => {
  const unit = renderSystemdService({ homeDir: '/home/ana', nodeBin: '/usr/bin/node', pulldBin: '/usr/bin/pulld', profilePath: '/home/ana/p.yaml' })
  expect(unit).toMatchObject({ value: expect.stringContaining('\nKillMode=mixed\n') })
})
