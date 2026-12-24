import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadRepoToolModule, runAutomationModule, runAutomationScript, runBuiltinAutomationModule } from 'pulldemon/automation'
import { BUILTIN_AUTOMATION_ROUTINES, resolveBuiltinAutomation } from 'pulldemon/automations'
import { createBuiltinReadTools, createPulldToolRegistry, definePulldTool } from 'pulldemon/tools'

const options = { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 } as const
const output = execFileSync(process.execPath, [fileURLToPath(new URL('../test/fixtures/public-consumer.js', import.meta.url))], options)
if (output.trim())
  throw new Error('Importing the public API must not run the CLI.')

if (typeof definePulldTool !== 'function' || typeof createPulldToolRegistry !== 'function' || createBuiltinReadTools().length === 0)
  throw new Error('pulldemon/tools subpath did not export expected runtime functions.')

if (typeof runAutomationScript !== 'function' || typeof runAutomationModule !== 'function' || typeof runBuiltinAutomationModule !== 'function' || typeof loadRepoToolModule !== 'function')
  throw new Error('pulldemon/automation subpath did not export expected runtime functions.')

if (BUILTIN_AUTOMATION_ROUTINES.length !== 8 || !resolveBuiltinAutomation('perf-review') || !resolveBuiltinAutomation('d1-query-review') || !resolveBuiltinAutomation('eval-review') || !resolveBuiltinAutomation('security-audit'))
  throw new Error('pulldemon/automations subpath did not export expected built-in routines.')

const help = execFileSync(process.execPath, [fileURLToPath(new URL('../../../bin/pulld.mjs', import.meta.url)), 'help'], options)
const requiredCommands = ['start', 'ps', 'action', 'submit', 'watch', 'cancel']
const missing = requiredCommands.filter(command => !help.includes(command))
if (missing.length > 0)
  throw new Error(`The packaged CLI help did not list required commands: ${missing.join(', ')}.`)

// Without its date, the program could never say that it is old, and nobody would notice. CI and the release demand it.
const version = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../../../bin/pulld.mjs', import.meta.url)), 'version', '--json'], options)) as { releasedAt?: string }
if ((version.releasedAt !== undefined || process.env.PULLDEMON_NEEDS_DATE === '1') && !/^\d{4}-\d{2}-\d{2}$/.test(version.releasedAt ?? ''))
  throw new Error('The build did not put its date into the program.')
