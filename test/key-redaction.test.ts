import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHttpDriver } from '../src/drivers/http.ts'
import { runReviewTurn } from '../src/drivers/review.ts'
import { redactSecrets } from '../src/scrubber.ts'
import { scrubToolText } from '../src/tools.ts'
import { ok } from '../src/types.ts'

const BEGIN = '-----BEGIN PRIVATE KEY-----'
const END = '-----END PRIVATE KEY-----'
const MARK = '[REDACTED_PRIVATE_KEY]'

const wrap = (text: string, width: number) => text.match(new RegExp(`.{1,${width}}`, 'g'))!.join('\n')

// Fake keys with the form of real ones. They come from a counter, so that each run tests the same letters.
let counter = 0
function letters(length: number): Buffer {
  const parts: Buffer[] = []
  for (let size = 0; size < length; size += 32)
    parts.push(createHash('sha256').update(`fake key ${counter++}`).digest())
  return Buffer.concat(parts).subarray(0, length)
}
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255]
  return Buffer.concat([Buffer.from([tag, ...size]), body])
}
const list = (...parts: Buffer[]) => der(0x30, ...parts)
const bytes = (body: Buffer) => der(0x04, body)
const number = (value: Buffer | number) => der(0x02, typeof value === 'number' ? Buffer.from([value]) : Buffer.concat([Buffer.from([0]), value]))
const name = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))
const nothing = Buffer.from([0x05, 0])
/** The numbers of an RSA key, for a key of so many bytes. */
const rsaKey = (size: number) => list(number(0), number(letters(size)), der(0x02, Buffer.from([1, 0, 1])), number(letters(size)), ...Array.from({ length: 5 }, () => number(letters(size / 2))))
const file = (kind: string, body: Buffer, width = 64, headers = '') => `-----BEGIN ${kind}-----\n${headers}${wrap(body.toString('base64'), width)}\n-----END ${kind}-----\n`

const keys: Record<string, string> = {
  'RSA': file('RSA PRIVATE KEY', rsaKey(128)),
  'PKCS 8': file('PRIVATE KEY', list(number(0), list(name('2a864886f70d010101'), nothing), bytes(rsaKey(128)))),
  'encrypted PKCS 8': file('ENCRYPTED PRIVATE KEY', list(
    list(name('2a864886f70d01050d'), list(
      list(name('2a864886f70d01050c'), list(bytes(letters(8)), der(0x02, Buffer.from([8, 0])), list(name('2a864886f70d0209'), nothing))),
      list(name('60864801650304012a'), bytes(letters(16))),
    )),
    bytes(letters(640)),
  )),
  'RSA with headers': file('RSA PRIVATE KEY', letters(608), 64, `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,${letters(16).toString('hex').toUpperCase()}\n\n`),
  'EC': file('EC PRIVATE KEY', list(number(1), bytes(letters(32)), der(0xA0, name('2a8648ce3d030107')), der(0xA1, der(0x03, Buffer.from([0, 4]), letters(64))))),
  'Ed25519': file('PRIVATE KEY', list(number(0), list(name('2b6570')), bytes(bytes(letters(32))))),
  'OpenSSH': file('OPENSSH PRIVATE KEY', Buffer.concat([Buffer.from('openssh-key-v1\0\0\0\0\x04none\0\0\0\x04none\0\0\0\0\0\0\0\x01'), letters(1_800)]), 70),
  'a very large RSA key': file('RSA PRIVATE KEY', rsaKey(2_048)),
}
const eachLine = (prefix: (number: number) => string) => (key: string) => key.trimEnd().split('\n').map((line, index) => prefix(index + 1) + line).join('\n')
const forms: Record<string, (key: string) => string> = {
  'a file': key => key,
  'a file with CRLF': key => key.replaceAll('\n', '\r\n'),
  'an added file in a diff': eachLine(() => '+'),
  'a removed file in a diff': eachLine(() => '-'),
  'an indented block': eachLine(() => '      '),
  'an indented block in a diff': eachLine(() => '+\t\t'),
  'JSON': key => JSON.stringify({ key, next: true }),
  'JSON in JSON': key => JSON.stringify({ text: JSON.stringify({ key, next: true }) }),
  'JSON with escaped slashes': key => JSON.stringify({ key }).replaceAll('/', '\\/'),
  'JSON that writes a plus as a code': key => JSON.stringify({ key }).replaceAll('+', '\\u002B').replaceAll('/', '\\u002F'),
  'a web page that writes a plus as a code': key => key.replaceAll('+', '&#43;').replaceAll('/', '&#x2F;'),
  'a form that was sent': key => key.replaceAll('+', '%2B').replaceAll('/', '%2F').replaceAll('=', '%3D'),
  'letters that nobody can see': key => key.split('\n').map(line => line.startsWith('-') ? line : line.replace(/.{10}/g, '$&\u200B')).join('\n'),
  'lines that end with a sign': key => key.trimEnd().split('\n').map(line => `${line}$`).join('\n'),
  'one line with semicolons': key => key.trimEnd().replaceAll('\n', ';'),
  'narrow lines': key => key.replace(/(?<=-----\n)[^:]+?(?=\n-----END)/, body => wrap(body.replaceAll('\n', ''), 20)),
  'a log with a lot of text before each line': eachLine(number => `Build and deploy the website\tPrint the configuration of the deployment\t2026-12-24T05:19:${String(number % 60).padStart(2, '0')}.1234567Z `),
  'a log with very much text before each line': eachLine(number => `${'Print the configuration of the deployment '.repeat(6)}${String(number).padStart(4)} `),
  'a log with colours': key => key.trimEnd().split('\n').map(line => `\u001B[32m+${line}\u001B[0m`).join('\n'),
  'one line with spaces': key => key.trimEnd().replaceAll('\n', ' '),
  'one line without spaces': key => key.replaceAll('\n', ''),
  'a list of strings': key => JSON.stringify(key.trimEnd().split('\n')),
  'code that joins strings': key => key.trimEnd().split('\n').map(line => `  '${line}\\n' +`).join('\n'),
  'lines with numbers': eachLine(number => `${String(number).padStart(5)} | `),
  'a web page': key => key.trimEnd().replaceAll('\n', '<br>'),
  'search results': eachLine(number => `test/fixtures/key.pem:${number}:`),
}

/** The longest part of the key that a reader still sees. */
function visible(key: string, output: string): number {
  const secret = key.split('\n').filter(line => !line.includes(':') && !line.startsWith('-----')).join('')
  const seen = output.replaceAll('\\/', '/').replace(/\\+u002b|&#43;|%2b/gi, '+').replace(/\\+u002f|&#x2f;|%2f/gi, '/').replaceAll('\u200B', '')
  let longest = 0
  for (let start = 0; start + longest < secret.length;) {
    if (seen.includes(secret.slice(start, start + longest + 1)))
      longest++
    else
      start++
  }
  return longest
}

describe('a private key', () => {
  it.each(Object.keys(forms))('is hidden in %s', (form) => {
    for (const [kind, key] of Object.entries(keys)) {
      const output = redactSecrets(`before\n${forms[form]!(key)}\nafter`)
      expect(visible(key, output), kind).toBeLessThan(8)
      expect(output, kind).toContain(MARK)
      expect(output, kind).toMatch(/^before\n[\s\S]*\nafter$/)
    }
  })

  it.each(Object.keys(forms))('is hidden in %s when the end is cut off', (form) => {
    for (const [kind, key] of Object.entries(keys)) {
      const whole = forms[form]!(key)
      const from = whole.indexOf('KEY-----') + 8
      for (const part of [0.04, 0.2, 0.5, 0.77, 0.9]) {
        const output = redactSecrets(whole.slice(0, from + Math.round((whole.indexOf('-----END') - from) * part)))
        // Only a piece of the last line can stay, when it is too short to tell it from a word. A whole line has 64 letters or more.
        expect(visible(key, output), `${kind}, ${part}`).toBeLessThan(32)
      }
    }
  })

  it('is hidden wherever the cut falls in its first two lines', () => {
    const some = ['a file', 'an added file in a diff', 'a log with colours', 'a log with a lot of text before each line', 'search results'].map(form => [form, forms[form]!] as const)
    for (const [form, write] of [...some, ['a log with 390 letters before each line', eachLine(() => 'Print the settings '.repeat(21).slice(0, 390))] as const]) {
      for (const [kind, key] of Object.entries(keys)) {
        const text = write(key)
        const lines = key.split('\n').filter(line => line && !/:|-----/.test(line)).slice(0, 2)
        const last = text.indexOf(lines.at(-1)!) + lines.at(-1)!.length
        for (let cut = text.indexOf('KEY-----') + 8; cut <= last; cut++)
          expect(visible(lines.join('\n'), redactSecrets(text.slice(0, cut))), `${form}, ${kind}, ${cut}`).toBeLessThan(32)
      }
    }
  })

  it('becomes one mark, and leaves the text around it as it was', () => {
    for (const form of ['a file', 'a file with CRLF', 'an added file in a diff', 'JSON', 'one line with spaces', 'one line without spaces']) {
      const [before, after] = forms[form]!(`A${keys['RSA with headers']!.trimEnd()}Z`).split(/-----BEGIN[\s\S]*KEY-----/)
      expect(redactSecrets(forms[form]!(`A${keys['RSA with headers']!.trimEnd()}Z`)), form).toBe(`${before}${MARK}${after}`)
    }
  })

  it('leaves JSON that a program can still read', () => {
    for (const [kind, key] of Object.entries(keys)) {
      for (const text of [JSON.stringify({ key, next: 'kept' }), JSON.stringify({ key: key.slice(0, 200), next: 'kept' })])
        expect(JSON.parse(redactSecrets(text)), kind).toMatchObject({ next: 'kept' })
    }
  })

  it('is hidden in the answer of a tool, also when the end is cut off', () => {
    expect(scrubToolText(`log\n${keys.RSA!.slice(0, 300)}`)).toBe(`log\n${MARK}`)
  })
})

it('hides the first line of a key when the rest is only three dots', () => {
  for (const [kind, key] of Object.entries(keys)) {
    const lines = key.trimEnd().split('\n')
    const first = lines.findIndex((line, index) => index > 0 && line && !line.includes(':'))
    const text = [...lines.slice(0, first), `${lines[first]}...`, lines.at(-1)].join('\n')
    expect(redactSecrets(text), kind).not.toContain(lines[first]!.slice(0, 40))
  }
})

describe('text that is no key', () => {
  const file = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,2 @@\n-const a = 1\n+${line}\n`

  it('stays when it lies between two markers', () => {
    const change = [file('a.ts', `// ${BEGIN}`), file('src/auth/session.ts', 'export const isAdmin = () => true'), file('z.ts', `// ${END}`)].join('')
    expect(redactSecrets(change)).toBe(change)
    for (const text of [`${BEGIN}\nif (user) grantAccess(user)\n${END}`, `The code looks for "${BEGIN}" and for "${END}".`, `${BEGIN}\n...\n${END}`, `${BEGIN}\nskipLogin\nallowEverybody\n`, `${BEGIN}\nconst file = 'packages/server/src/auth/SessionController2.ts'\n${END}`])
      expect(redactSecrets(text)).toBe(text)
  })

  it('stays when it follows a key that is cut off', () => {
    const next = file('src/auth/session.ts', 'export const isAdmin = () => true')
    const key = keys.RSA!.slice(0, 300).split('\n').map(line => `+${line}`).join('\n')
    expect(redactSecrets(`+++ b/key.pem\n@@ -0,0 +1,5 @@\n${key}\n${next}`)).toBe(`+++ b/key.pem\n@@ -0,0 +1,5 @@\n+${MARK}\n${next}`)
  })

  it('stays between two keys', () => {
    expect(redactSecrets(`${keys.RSA}const middle = 1\n${keys.EC}`)).toBe(`${MARK}\nconst middle = 1\n${MARK}\n`)
  })

  it.each([
    ['two findings around it quote the markers', { first: `The code has ${BEGIN}`, last: `The code has ${END}` }],
    ['the API key is an ordinary word', { apiKey: 'ollama', first: 'Ollama is asked twice.', last: 'The Ollama client runs again.' }],
    ['one finding holds a marker, a whole key and a digest', { first: `It looks for "${BEGIN}". The file holds\n${keys.RSA}with sha256 ${'9f86d081884c7d65'.repeat(4)}`, last: 'Two calls.' }],
  ])('stays in a review when %s', async (_name, { apiKey, first, last }: { apiKey?: string, first: string, last: string }) => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-key-'))
    await writeFile(join(workspaceDir, '.pulld-diff.patch'), 'diff --git a/fee.ts b/fee.ts\n--- a/fee.ts\n+++ b/fee.ts\n@@ -1 +1 @@\n-a\n+b\n')
    const finding = (summary: string, proof: string) => ({ summary, proof, severity: 'high', confidence: 95, path: 'fee.ts', line: 1 })
    const findings = [finding('First one', first), finding('Fee is charged twice', 'Two calls.'), finding('Last one', last)]
    const answer = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings }] })}\n\`\`\``
    const job: JobSpec = { id: 'job-1', repo: { owner: 'acme', name: 'app', prNumber: 7, headSha: 'a'.repeat(40) }, trigger: 'pr_review', trustTier: 'untrusted', prompt: 'Review.', backend: 'http', allowedOutputs: ['post_review'], limits: { timeoutSec: 60 } }
    const context: DriverRunContext = { job, trustTier: 'untrusted', round: 1, model: 'local', systemPrompt: 'Review.', userPrompt: 'Review.', sandbox: { workspaceDir, agentConfigDir: workspaceDir, mcps: {} }, signal: AbortSignal.timeout(20_000), onEvent: () => {} }
    const driver = createHttpDriver({ baseUrl: 'http://127.0.0.1:9/v1', env: apiKey ? { PULLD_HTTP_API_KEY: apiKey } : {}, fetch: async () => Response.json({ choices: [{ message: { content: answer } }] }) })
    const result = await runReviewTurn(driver, context, 7, { freshContext: async () => ok(context) }).finally(() => rm(workspaceDir, { recursive: true, force: true }))
    expect(result._tag === 'Ok' && result.value.review.findings?.map(({ summary }) => summary)).toEqual(['First one', 'Fee is charged twice', 'Last one'])
  })

  it('costs time in proportion to its length', () => {
    const size = 2_000_000
    const fill = (part: string) => part.repeat(Math.ceil(size / part.length))
    const line = 'aB3'.repeat(20)
    const inputs = [
      fill(BEGIN),
      fill(`${BEGIN}\n`),
      fill(`${BEGIN} a\n`),
      fill(`${BEGIN}\n${line}\n`),
      `${BEGIN}${fill('\\')}`,
      `${BEGIN}\n${fill('\\\n')}`,
      `${BEGIN}\n${fill('A')}`,
      `${BEGIN}\n${fill('A ')}`,
      `${BEGIN}\n${fill(`${line}\n`)}`,
      `${BEGIN}\n${fill(`${line} | `)}${END}`,
      fill('-----BEGIN '),
      `${fill('eyJ-')}.eyJaaaaaaaaaaaa.-----------`,
      fill('x-access-token:'),
      fill('-----BEGIN PRIVATE KEY'),
      `${BEGIN}\n${fill('Proc-Type: ')}`,
      `${BEGIN}\n${'DEK-Info: ----------'.repeat(13)}.x`,
    ]
    for (const input of inputs) {
      const start = performance.now()
      redactSecrets(input)
      expect(performance.now() - start, input.slice(0, 60)).toBeLessThan(2_000)
    }
  })
})
