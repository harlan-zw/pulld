import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { expect, it } from 'vitest'
import { BWRAP_PROBE_ARGS } from '../src/sandbox.ts'
import { renderSystemdService } from '../src/service.ts'

/*
 * Starts Bubblewrap under the real systemd of a person, with the settings of our own service file.
 * It makes one short unit without a name of its own, so it never touches an installed service.
 * .github/workflows/sandbox-help.yml runs it on each Ubuntu, after AppArmor lets Bubblewrap start in a terminal.
 */
const enabled = process.platform === 'linux' && process.env.PULLD_TEST_SERVICE_SANDBOX === '1'

function startInUnit(settings: readonly string[]): { status: number | null, stderr: string } {
  const { status, stderr } = spawnSync('systemd-run', ['--user', '--wait', '--pipe', '--collect', '--quiet', ...settings.flatMap(setting => ['--property', setting]), 'bwrap', ...BWRAP_PROBE_ARGS], { encoding: 'utf8', timeout: 30_000 })
  return { status, stderr }
}

it.runIf(enabled)('starts a sandbox inside the service that we install', () => {
  const unit = renderSystemdService({ homeDir: '/home/ana', nodeBin: '/usr/bin/node', pulldBin: '/usr/bin/pulld', profilePath: '/home/ana/.config/pulld/profile.yaml', useBwrap: true, pathEnv: '/usr/bin:/bin' })
  if (unit._tag === 'Err')
    throw new Error(unit.error.message)
  const service = /\[Service\]\n([\s\S]*?)\n\n/.exec(unit.value)![1]!.split('\n')
  // These name files that do not exist here, or start the unit again and again.
  const settings = service.filter(line => !/^(?:Type|ExecStart|EnvironmentFile|Restart|RestartSec)=/.test(line))
  expect(settings.length).toBeGreaterThan(2)
  expect(startInUnit(settings)).toEqual({ status: 0, stderr: '' })
})
