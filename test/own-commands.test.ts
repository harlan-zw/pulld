import type { RelayDeployResult } from '../src/relay-deploy.ts'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { describeOwnCommands } from '../src/installed-copy.ts'
import { createControlSocketUiBackend } from '../src/local-ui.ts'
import { formatRelayDeployTextOutput } from '../src/relay-deploy.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const PROGRAM = 'node_modules/pulldemon/bin/pulld.mjs'
const installFirst = 'npm install --global pulldemon'

/** A person whose Pulldemon is `program`, with the `pulldemon` command in the folders of `commands`. */
async function person(program: string, commands: string[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-commands-')))
  roots.push(root)
  for (const file of [program, ...commands.map(folder => `${folder}/pulldemon`)]) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), '#!/bin/sh\n', { mode: 0o755 })
  }
  const env = { HOME: root, PATH: [...commands.map(folder => join(root, folder)), '/nonexistent'].join(':') }
  return { env, program: join(root, program) }
}

const throughNpx = () => person(`.npm/_npx/1a2b/${PROGRAM}`, ['.npm/_npx/1a2b/node_modules/.bin'])
const installed = () => person(`.npm-global/lib/${PROGRAM}`, ['.npm-global/bin'])

describe('hints name a command that this person has', () => {
  it.each([
    ['npx', throughNpx, 'npx pulldemon'],
    ['npx, with an installed copy too', () => person(`.npm/_npx/1a2b/${PROGRAM}`, ['.npm/_npx/1a2b/node_modules/.bin', '.npm-global/bin']), 'npx pulldemon'],
    ['a folder of its own, through npx', () => person(`tools/${PROGRAM}`, ['tools/node_modules/.bin']), 'npx pulldemon'],
    ['a global install outside PATH', () => person(`.npm-global/lib/${PROGRAM}`, []), 'npx pulldemon'],
    ['a global install', installed, 'pulldemon'],
  ])('%s', async (_name, start, command) => {
    const { env, program } = await start()
    const own = describeOwnCommands(program, env)
    expect(own.pulldemon).toBe(command)
    expect(own.installService(' --dry-run')).toEqual([...(command === 'pulldemon' ? [] : [installFirst]), 'pulldemon service install --dry-run'])
  })

  it('after init', async () => {
    const init = async ({ env, program }: Awaited<ReturnType<typeof person>>) => {
      let text = ''
      expect(await runCli(['init'], { env, pulldBin: program, drivers: [], stdout: chunk => void (text += chunk), stderr: () => {} })).toBe(0)
      return text.slice(text.indexOf('Next step'))
    }
    expect(await init(await throughNpx())).toBe(`Next step (optional): preview the background service.\n  ${installFirst}\n  pulldemon service install --dry-run\n`)
    expect(await init(await installed())).toBe('Next step (optional): preview the background service.\n  pulldemon service install --dry-run\n')
  })

  // npx takes an installed copy when there is one, so these work for every person.
  it('in an error', async () => {
    const { env, program } = await throughNpx()
    const fail = async (args: string[], more: Parameters<typeof runCli>[1] = {}) => {
      let text = ''
      expect(await runCli(args, { env, pulldBin: program, stdout: chunk => void (text += chunk), stderr: chunk => void (text += chunk), ...more })).toBe(1)
      return text
    }
    expect(await fail(['reviw'])).toContain('Run "npx pulldemon help" for usage.')
    expect(await fail(['doctor'], { drivers: [] })).toContain('select a local model with "npx pulldemon review --driver http"')
    expect(await fail(['app', 'create'])).toContain('for "npx pulldemon app create"')
  })

  it('in the local page', async () => {
    const offline = async ({ env, program }: Awaited<ReturnType<typeof person>>) => {
      const backend = createControlSocketUiBackend({ env, program, socketPath: join(env.HOME, 'none.sock') })
      const { message } = await backend.getStatus()
      expect(await backend.pause('all')).toMatchObject({ _tag: 'Err', error: { message } })
      return message
    }
    expect(await offline(await throughNpx())).toBe('Daemon not running. Run `npx pulldemon start`. To keep it in the background, run `npm install --global pulldemon`, then `pulldemon service install`.')
    expect(await offline(await installed())).toBe('Daemon not running. Run `pulldemon start`. To keep it in the background, run `pulldemon service install`.')
  })

  it('after a relay deployment', async () => {
    const result: RelayDeployResult = {
      action: 'deployed',
      workerName: 'my-relay',
      relayDir: '/relay',
      relayUrl: 'https://relay.example',
      allowedOwners: [],
      allowedRepos: [],
      secretsToSet: [],
      secretsToDelete: [],
      daemonEnvPath: '/daemon.env',
      commands: [],
    }
    const steps = async ({ env, program }: Awaited<ReturnType<typeof person>>) => formatRelayDeployTextOutput(result, describeOwnCommands(program, env)).split('Next steps:\n')[1]
    expect(await steps(await throughNpx())).toBe(`  npx pulldemon init --relay https://relay.example\n  ${installFirst}\n  pulldemon service install --relay https://relay.example --dry-run\n`)
    expect(await steps(await installed())).toBe('  pulldemon init --relay https://relay.example\n  pulldemon service install --relay https://relay.example --dry-run\n')
  })

  it.each([
    [{ ok: true, connectedWorkers: 0 }, 'start --relay https://relay.example'],
    [{ ok: true }, 'status'],
  ])('in doctor, when the relay says %j', async (health, command) => {
    const remedy = async ({ env, program }: Awaited<ReturnType<typeof person>>) => {
      let text = ''
      await runCli(['doctor', '--relay', 'https://relay.example', '--json'], { env, pulldBin: program, drivers: [], fetch: async () => Response.json(health), stdout: chunk => void (text += chunk), stderr: () => {} })
      return (JSON.parse(text) as { checks: { id: string, remedy?: string }[] }).checks.find(check => check.id === 'relay')?.remedy
    }
    expect(await remedy(await throughNpx())).toContain(`npx pulldemon ${command}`)
    expect(await remedy(await installed())).toMatch(new RegExp(`(?<!npx )pulldemon ${command}`))
  })
})
