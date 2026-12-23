// Throwaway. Runs the real command against real GitHub with a stub agent. No model runs.
import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { runCli } from '../../src/cli.ts'
import { err, ok } from '../../src/types.ts'

const [number, mode] = process.argv.slice(2)
const bug = { summary: 'Test finding from a stub agent', proof: 'No model read this change.', fix: 'Nothing to do.', severity: 'high', confidence: 95, path: 'PROBE.md', line: 1 }
let context = ''
const driver = {
  id: 'claude',
  probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Stub' }),
  run: async ({ job, sandbox }: any) => {
    context = execFileSync('ls', [sandbox.workspaceDir], { encoding: 'utf8' }).split('\n').join(' ')
    return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: job.repo.prNumber, event: mode === 'bug' ? 'REQUEST_CHANGES' : 'COMMENT', body: 'Test comment from a stub agent. No model read this change.', comments: [], findings: mode === 'bug' ? [bug] : [] }] })
  },
  resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
}
const code = await runCli(['review', '--pr', number!, '--post', '--unsafe-no-sandbox'], { drivers: [driver as any], platform: 'linux', probeSandbox: () => false })
console.log({ mode, code, workspace: context })
