import type { WatchExec } from '../src/watch/github.ts'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ok } from '../src/types.ts'
import { createPullRequestPoller } from '../src/watch/github.ts'

const sha = (letter: string): string => letter.repeat(40)
const DATE = 'Thu, 24 Dec 2026 12:00:00 GMT'

function pull(number: number, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Change ${number}`,
    html_url: `https://github.com/acme/app/pull/${number}`,
    draft: false,
    updated_at: '2026-12-24T11:58:00Z',
    user: { id: 7, login: 'ana', type: 'User' },
    base: { ref: 'main', repo: { full_name: 'acme/app', private: true } },
    head: { sha: sha('a'), repo: { full_name: 'acme/app' } },
    ...changes,
  }
}

/** The exact text that `gh api --include` prints: LF after the status line, CRLF after each header. */
function answer(status: string, headers: Record<string, string>, body = '', stderr = ''): { exitCode: number, stdout: string, stderr: string } {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
  return { exitCode: status.startsWith('200') ? 0 : 1, stdout: `HTTP/2.0 ${status}\n${lines}\r\n${body}`, stderr }
}

function setup(answers: (ReturnType<typeof answer> | Error)[]): { calls: string[][], poll: ReturnType<typeof createPullRequestPoller> } {
  const calls: string[][] = []
  const exec: WatchExec = async (command, args) => {
    calls.push([command, ...args])
    const next = answers.shift()!
    if (next instanceof Error)
      throw next
    return next
  }
  return { calls, poll: createPullRequestPoller({ exec, repository: 'acme/app', readOwner: async () => ok({ _tag: 'Yours' }) }) }
}

describe('watching pull requests on GitHub', () => {
  it('sends the last ETag, and reads an unchanged list for free', async () => {
    const { calls, poll } = setup([
      answer('200 OK', { Date: DATE, Etag: 'W/"one"' }, JSON.stringify([pull(1)])),
      answer('304 Not Modified', { Etag: 'W/"one"' }, '', 'unexpected end of JSON input'),
    ])
    expect(await poll()).toMatchObject({ value: { _tag: 'Changed', pullRequests: [{ number: 1, headSha: sha('a'), baseRef: 'main', draft: false, owner: { _tag: 'Yours' } }] } })
    expect(calls[0]).not.toContain('--header')
    expect(await poll()).toEqual(ok({ _tag: 'Unchanged' }))
    expect(calls[1]).toContain('If-None-Match: W/"one"')
  })

  it('skips caching the ETag when any pull request has unknown ownership so the next check retries it', async () => {
    const calls: string[][] = []
    const answers = [
      answer('200 OK', { Date: DATE, Etag: 'W/"one"' }, JSON.stringify([pull(1), pull(2)])),
      answer('200 OK', { Date: DATE, Etag: 'W/"one"' }, JSON.stringify([pull(1), pull(2)])),
    ]
    let resolved = false
    const poll = createPullRequestPoller({
      repository: 'acme/app',
      exec: async (command, args) => {
        calls.push([command, ...args])
        return answers.shift()!
      },
      readOwner: async raw => ok(raw.number === 2 && !resolved ? { _tag: 'Unknown' } : { _tag: 'Yours' }),
    })
    expect(await poll()).toMatchObject({ value: { _tag: 'Changed', pullRequests: [{ number: 1, owner: { _tag: 'Yours' } }, { number: 2, owner: { _tag: 'Unknown' } }] } })
    resolved = true
    expect(await poll()).toMatchObject({ value: { _tag: 'Changed', pullRequests: [{ number: 1, owner: { _tag: 'Yours' } }, { number: 2, owner: { _tag: 'Yours' } }] } })
    expect(calls[1]).not.toContain('--header')
  })

  it('never writes to GitHub', async () => {
    const { calls, poll } = setup([answer('200 OK', { Date: DATE }, '[]')])
    await poll()
    expect(calls[0]!.slice(0, 2)).toEqual(['gh', 'api'])
    expect(calls[0]!.some(arg => ['--method', '-X', '--field', '-f', '-F', '--raw-field', '--input'].includes(arg))).toBe(false)
  })

  it('measures the last push with the clock of GitHub', async () => {
    const { poll } = setup([answer('200 OK', { Date: DATE, Etag: '"1"' }, JSON.stringify([pull(1)]))])
    const before = Date.now()
    const result = await poll()
    const pushedAt = result._tag === 'Ok' && result.value._tag === 'Changed' ? result.value.pullRequests[0]!.pushedAt : 0
    expect(Math.abs(before - 120_000 - pushedAt)).toBeLessThan(5000)
  })

  it('reads every page, and forgets the ETag when a later page fails', async () => {
    const link = { Link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"' }
    const { calls, poll } = setup([
      answer('200 OK', { Date: DATE, Etag: '"1"', ...link }, JSON.stringify([pull(1)])),
      answer('502 Bad Gateway', {}, ''),
      answer('200 OK', { Date: DATE, Etag: '"1"', ...link }, JSON.stringify([pull(1)])),
      answer('200 OK', { Date: DATE, Etag: '"2"' }, JSON.stringify([pull(2)])),
    ])
    expect(await poll()).toMatchObject({ _tag: 'Err' })
    expect(await poll()).toMatchObject({ value: { pullRequests: [{ number: 1 }, { number: 2 }] } })
    expect(calls[2]).not.toContain('--header')
  })

  it('accepts a pull request whose author or fork was deleted', async () => {
    const { poll } = setup([answer('200 OK', { Date: DATE }, JSON.stringify([pull(1, { user: null, head: { sha: sha('a'), repo: null } })]))])
    expect(await poll()).toMatchObject({ value: { pullRequests: [{ number: 1 }] } })
  })

  it.each([
    ['a wrong name or no access', answer('404 Not Found', {}, '{"message":"Not Found"}', 'gh: Not Found (HTTP 404)'), { _tag: 'Configuration', message: 'GitHub can\'t show acme/app to you. Check the name, and check that your GitHub login can open it.' }],
    ['an old login', answer('401 Unauthorized', {}, '{}', 'gh: Bad credentials (HTTP 401)'), { _tag: 'Authorization', message: 'GitHub does not accept your login. Run gh auth login.' }],
    ['no login', { exitCode: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' }, { _tag: 'Authorization', message: 'GitHub does not accept your login. Run gh auth login.' }],
    ['a company sign-in', answer('403 Forbidden', {}, '{}', 'gh: Resource protected by organization SAML enforcement.\nAuthorize in your web browser: https://github.com/orgs/acme/sso?authorization_request=A1\n'), { _tag: 'Authorization', message: 'Your company needs a new sign-in for acme/app. Open https://github.com/orgs/acme/sso?authorization_request=A1' }],
    ['no network', { exitCode: 1, stdout: '', stderr: 'error connecting to api.github.com' }, { _tag: 'Transient', message: 'GitHub did not answer.' }],
    ['a broken answer', answer('200 OK', { Date: DATE }, '[{"number":1'), { _tag: 'Transient' }],
    ['no GitHub CLI', Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }), { _tag: 'Configuration', message: 'GitHub CLI is not installed. Get it from https://cli.github.com, then run gh auth login.' }],
  ])('explains %s', async (_name, response, error) => {
    expect(await setup([response]).poll()).toMatchObject({ _tag: 'Err', error })
  })

  it('takes no reset time from a limit that is not used up', async () => {
    const limited = answer('403 Forbidden', { 'X-Ratelimit-Remaining': '4870', 'X-Ratelimit-Reset': String(Math.floor(Date.now() / 1000) + 3000) }, '{}', 'gh: You have exceeded a secondary rate limit. (HTTP 403)')
    const result = await setup([limited]).poll()
    expect(result).toMatchObject({ error: { _tag: 'Capacity' } })
    expect(result).not.toHaveProperty('error.retryAt')
  })

  it('knows a secondary rate limit that gives no time', async () => {
    const limited = answer('403 Forbidden', { 'X-Ratelimit-Remaining': '4870' }, '{}', 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)')
    expect(await setup([limited]).poll()).toMatchObject({ _tag: 'Err', error: { _tag: 'Capacity', message: 'GitHub asked for fewer requests.' } })
  })

  it('passes on the time when GitHub allows requests again', async () => {
    const soon = await setup([answer('403 Forbidden', { 'Retry-After': '600', 'X-Ratelimit-Remaining': '12' }, '{}')]).poll()
    expect(soon).toMatchObject({ error: { _tag: 'Capacity' } })
    expect(Date.parse(soon._tag === 'Err' ? soon.error.retryAt! : '') - Date.now()).toBeGreaterThan(590_000)

    const reset = Math.floor(Date.now() / 1000) + 1800
    expect(await setup([answer('429 Too Many Requests', { 'X-Ratelimit-Remaining': '0', 'X-Ratelimit-Reset': String(reset) })]).poll())
      .toMatchObject({ error: { _tag: 'Capacity', retryAt: new Date(reset * 1000).toISOString() } })
  })
})

// Go reads SSL_CERT_FILE only on Linux.
describe.skipIf(process.platform !== 'linux')('the real GitHub CLI', () => {
  it('reads a list, then a 304, from a fake GitHub on this machine', async (context) => {
    const dir = mkdtempSync(join(tmpdir(), 'pulld-gh-'))
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
    const etags: (string | undefined)[] = []
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
      etags.push(request.headers['if-none-match'])
      response.setHeader('etag', '"abc"')
      if (request.headers['if-none-match'] === '"abc"')
        return response.writeHead(304).end()
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify([pull(1, { extra: 'x'.repeat(5000) })]))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      const env = { PATH: process.env.PATH, HOME: dir, GH_CONFIG_DIR: dir, GH_HOST: `localhost:${port}`, GH_ENTERPRISE_TOKEN: 'fake', SSL_CERT_FILE: cert, GH_NO_UPDATE_NOTIFIER: '1' }
      const poll = createPullRequestPoller({
        repository: 'acme/app',
        readOwner: async () => ok({ _tag: 'Yours' }),
        exec: (command, args) => new Promise((resolve, reject) => {
          execFile(command, args, { env }, (error, stdout, stderr) => {
            if (error && typeof error.code === 'string')
              reject(error)
            else
              resolve({ exitCode: error ? 1 : 0, stdout, stderr })
          })
        }),
      })
      const first = await poll()
      if (first._tag === 'Err' && first.error.message.includes('not installed'))
        return context.skip()
      expect(first).toMatchObject({ value: { _tag: 'Changed', pullRequests: [{ number: 1, headSha: sha('a') }] } })
      expect(await poll()).toEqual(ok({ _tag: 'Unchanged' }))
      expect(etags).toEqual([undefined, '"abc"'])
    }
    finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
