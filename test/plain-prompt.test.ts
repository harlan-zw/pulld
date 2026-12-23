import type { DriverRunContext } from '../src/drivers/index.ts'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDriverSystemPrompt, createDefaultDrivers } from '../src/drivers/index.ts'
import { escapeFileMentions } from '../src/drivers/plain-prompt.ts'

describe('escapeFileMentions', () => {
  it.each([
    ['see @/srv/notes.txt', 'see @ /srv/notes.txt'],
    ['@~/notes.txt', '@ ~/notes.txt'],
    ['@~ana/notes.txt', '@ ~ana/notes.txt'],
    ['@../notes.txt', '@ ../notes.txt'],
    ['@..', '@ ..'],
    ['@docs/../../notes.txt', '@ docs/../../notes.txt'],
    ['@a@b/../../notes.txt', '@ a@b/../../notes.txt'],
    ['@"/srv/my notes.txt"', '@ "/srv/my notes.txt"'],
    ['@"my docs/../../notes.txt"', '@ "my docs/../../notes.txt"'],
    ['@"my\ndocs/../../notes.txt"', '@ "my\ndocs/../../notes.txt"'],
    ['@file:///srv/notes.txt', '@ file:///srv/notes.txt'],
    ['@C:\\notes.txt', '@ C:\\notes.txt'],
    ['@\\\\host\\share', '@ \\\\host\\share'],
    ['(@/srv/notes.txt)', '(@ /srv/notes.txt)'],
    ['見て。@/srv/notes.txt', '見て。@ /srv/notes.txt'],
    ['@\u200B/srv/notes.txt', '@ \u200B/srv/notes.txt'],
    ['\uFF20/srv/notes.txt', '\uFF20 /srv/notes.txt'],
    ['@@/../../srv/notes.txt', '@@ /../../srv/notes.txt'],
    ['+ @/srv/a @~/b', '+ @ /srv/a @ ~/b'],
  ])('puts a space in %j', (text, expected) => {
    expect(escapeFileMentions(text)).toBe(expected)
  })

  it.each([
    '@@ -1 +1 @@',
    '@@ -1,2 +1,2 @@ export function read() {',
    '@@@ -1 -1 +1 @@@',
    '+@Injectable()',
    ' @Component({ selector: "app" })',
    '+@app.route("/health")',
    '+@import "../theme.css";',
    '+@import"../theme.css";',
    '+import { Buffer } from "@types/node"',
    'pnpm add @types/node @nuxt/ui@^4.0.0 vue@~3.5.0',
    'import Card from \'@/components/Card.vue\'',
    'import { db } from "@@/server/db"',
    '<img src="@/assets/logo.png">',
    'url(~@/assets/logo.png)',
    '<Card @click="open" @update:model-value="save" />',
    'if (/^@/.test(name) || /[^@\\s]+@[^@\\s]+/.test(name))',
    'name.replace(/[@/]/g, "-")',
    'const name = /[@/-](v?\\d+)$/i',
    'const hunk = /^@@ -(\\d+) @@/.exec(line)',
    'NSLog(@"hello"); path = @"C# verbatim";',
    'git show HEAD@{1}..HEAD',
    'ana@example.com, git@github.com:harlan-zw/pulld.git',
    'uses: actions/checkout@v4',
    'curl -F file=@/tmp/a.png',
    'for (const x of [...@list]) { @spread...x }',
    'thanks @octocat and @org/team',
    '* @org/team',
    '```pulld-proposals\n{"proposals":[]}\n```',
  ])('keeps %j as it is', (text) => {
    expect(escapeFileMentions(text)).toBe(text)
  })

  it('keeps our own instructions as they are', () => {
    for (const allowedOutputs of [['post_review'], ['comment'], ['propose_patch']] as const) {
      const prompt = buildDriverSystemPrompt({ ...job, allowedOutputs: [...allowedOutputs] })
      expect(escapeFileMentions(prompt)).toBe(prompt)
    }
  })

  it('escapes once, however often it runs', () => {
    const once = escapeFileMentions('@/srv/notes.txt')
    expect(escapeFileMentions(once)).toBe(once)
  })

  it.each(['(@', ' @"', '@"a', '@a', '@/..', '\u200B@', '@(', '~@/../'])('reads a long run of %j quickly', (part) => {
    const text = part.repeat(200_000)
    const start = performance.now()
    escapeFileMentions(text)
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

const job: DriverRunContext['job'] = {
  id: 'job_1',
  repo: { owner: 'harlan-zw', name: 'pulld', headSha: 'a'.repeat(40) },
  trigger: 'issue_opened',
  trustTier: 'untrusted',
  backend: 'auto',
  prompt: '',
  allowedOutputs: ['comment'],
  limits: { timeoutSec: 20 },
}

describe('every command-line agent', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it.each(['claude', 'codex', 'agy', 'opencode'] as const)('gets the escaped prompt on each turn: %s', async (id) => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-plain-prompt-'))
    dirs.push(dir)
    const bin = join(dir, id)
    await writeFile(bin, `#!/bin/sh\ncat > "${dir}/stdin"\n`)
    await chmod(bin, 0o755)
    await mkdir(join(dir, 'workspace'))
    const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir }
    const driver = createDefaultDrivers({ env }).find(driver => driver.id === id)!
    const context: DriverRunContext = {
      job,
      trustTier: 'untrusted',
      round: 1,
      systemPrompt: 'Triage the issue.',
      userPrompt: 'Title: Crash\n\nSee @/srv/notes.txt and @types/node.',
      sandbox: { workspaceDir: join(dir, 'workspace'), agentConfigDir: join(dir, 'config'), mcps: {} },
      signal: new AbortController().signal,
      onEvent: () => {},
    }

    await driver.run(context)
    const prompt = await readFile(join(dir, 'stdin'), 'utf8')
    expect(prompt).toContain('See @ /srv/notes.txt and @types/node.')
    expect(prompt).toContain('The original text does not have that space.')

    await driver.run({ ...context, userPrompt: 'Use @types/node.' })
    expect(await readFile(join(dir, 'stdin'), 'utf8')).not.toContain('The original text')

    await driver.resume(context, 'session-1', {
      round: 2,
      passed: false,
      outputTail: 'FAIL @/srv/output.txt',
      priorFailures: [{ round: 1, summary: 'FAIL @~/summary.txt' }],
    })
    const resumed = await readFile(join(dir, 'stdin'), 'utf8')
    expect(resumed).toContain('FAIL @ /srv/output.txt')
    expect(resumed).toContain('FAIL @ ~/summary.txt')
  })
})
