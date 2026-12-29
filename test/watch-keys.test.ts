import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isSensitiveCredentialPath } from '../src/credential-path.ts'
import { createKeyFile, keyFileLines, readKeyFile } from '../src/watch/keys.ts'

const SECRET = 'sk-proj-this-must-never-be-printed'
let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pulld-keys-'))
  path = join(dir, 'pulld', 'watch.env')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(text: string, mode = 0o600): void {
  createKeyFile(path)
  writeFileSync(path, text)
  chmodSync(path, mode)
}

describe('the private key file of pulldemon watch', () => {
  it('reads known settings, and nothing else', () => {
    write(`# My keys\n\nOPENAI_API_KEY=${SECRET}\nexport PULLD_HTTP_MODEL="qwen3"\nPULLD_HTTP_BASE_URL = http://127.0.0.1:11434 \nOLLAMA_MODEL=\n`)
    expect(readKeyFile(path)).toEqual({ _tag: 'Ok', value: { OPENAI_API_KEY: SECRET, PULLD_HTTP_MODEL: 'qwen3', PULLD_HTTP_BASE_URL: 'http://127.0.0.1:11434' } })
  })

  it('is optional', () => {
    expect(readKeyFile(path)).toEqual({ _tag: 'Ok', value: {} })
  })

  it.each([0o640, 0o604, 0o620, 0o602, 0o644])('refuses a file that others can open: %o', (mode) => {
    write(`OPENAI_API_KEY=${SECRET}\n`, mode)
    const answer = readKeyFile(path)
    expect(answer).toMatchObject({ _tag: 'Err', error: { detail: `Other users on this machine can open ${path}, so Pulldemon does not use it.` } })
    expect(answer).toMatchObject({ error: { remedy: `Run chmod 600 ${path}. If someone else uses this machine, make a new key too.` } })
    expect(JSON.stringify(answer)).not.toContain(SECRET)
  })

  it('checks the real file behind a link', () => {
    const real = join(dir, 'real.env')
    write('')
    rmSync(path)
    writeFileSync(real, `OPENAI_API_KEY=${SECRET}\n`, { mode: 0o644 })
    chmodSync(real, 0o644)
    symlinkSync(real, path)
    expect(readKeyFile(path)).toMatchObject({ _tag: 'Err' })
    chmodSync(real, 0o600)
    expect(readKeyFile(path)).toMatchObject({ _tag: 'Ok' })
  })

  it('refuses a file of another user, and something that is not a file', () => {
    write(`OPENAI_API_KEY=${SECRET}\n`)
    expect(readKeyFile(path, process.getuid!() + 1)).toMatchObject({ _tag: 'Err', error: { detail: `${path} belongs to another user, so Pulldemon does not use it.` } })
    rmSync(path)
    execFileSync('mkfifo', ['-m', '600', path])
    expect(readKeyFile(path)).toMatchObject({ _tag: 'Err', error: { detail: `${path} is not a normal file.` } })
  })

  it.each([
    ['a key without its name', `${SECRET}\n`],
    ['a key that looks like a name', `${SECRET}==\n`],
    ['a wrong name', `OPENAI_APIKEY=${SECRET}\n`],
    ['a setting that could run code', `NODE_OPTIONS=--require=${SECRET}\n`],
  ])('names the line of a mistake, never its text: %s', (_name, text) => {
    write(`# My keys\n${text}`)
    const answer = readKeyFile(path)
    expect(answer).toEqual({ _tag: 'Err', error: { detail: `Pulldemon does not know the setting on line 2 of ${path}.`, remedy: 'Write it as OPENAI_API_KEY=your key, or remove the line.' } })
  })

  it('makes an empty private file once, and never touches it again', () => {
    expect(createKeyFile(path)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readKeyFile(path)).toEqual({ _tag: 'Ok', value: {} })
    write(`OPENAI_API_KEY=${SECRET}\n`)
    expect(createKeyFile(path)).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(`OPENAI_API_KEY=${SECRET}\n`)
  })

  it('names the exact lines, without any key', () => {
    expect(keyFileLines('codex', { OPENAI_API_KEY: SECRET, OPENROUTER_API_KEY: SECRET })).toEqual(['OPENAI_API_KEY='])
    expect(keyFileLines('http', { PULLD_HTTP_BASE_URL: 'http://127.0.0.1:11434', PULLD_HTTP_MODEL: 'qwen3' })).toEqual(['PULLD_HTTP_BASE_URL=http://127.0.0.1:11434', 'PULLD_HTTP_MODEL=qwen3'])
    const remote = keyFileLines('http', { PULLD_HTTP_BASE_URL: `https://ana:${SECRET}@models.example.com/v1`, PULLD_HTTP_API_KEY: SECRET, PULLD_HTTP_MODEL: 'big' })
    expect(remote).toEqual(['PULLD_HTTP_BASE_URL=', 'PULLD_HTTP_API_KEY=', 'PULLD_HTTP_MODEL=big'])
    expect(keyFileLines('http', { PULLD_HTTP_BASE_URL: `https://models.example.com/v1?key=${SECRET}`, PULLD_HTTP_MODEL: 'big' })[0]).toBe('PULLD_HTTP_BASE_URL=')
    expect(keyFileLines('claude', { OPENAI_API_KEY: SECRET })).toEqual([])
    expect(keyFileLines('opencode', { OPENROUTER_API_KEY: SECRET, PULLD_OPENCODE_MODEL: 'openai/gpt-5' })).toEqual(['OPENROUTER_API_KEY=', 'PULLD_OPENCODE_MODEL=openai/gpt-5'])
  })

  it('treats watch.env as a sensitive credential path', () => {
    expect(isSensitiveCredentialPath('.config/pulld/watch.env')).toBe(true)
  })
})
