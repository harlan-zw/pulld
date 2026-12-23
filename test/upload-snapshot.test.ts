import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAction } from '../src/action.ts'

let workspaceDir = ''
beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-upload-'))
  await writeFile(join(workspaceDir, 'index.ts'), 'export const ok = true\n', 'utf8')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(workspaceDir, { recursive: true, force: true })
})

/** Answers each upload in turn. The relay refuses a second upload to the same address, as the real one does. */
async function review(answers: Array<number | 'network error' | 'no answer'>, cancelAfterFirst = false) {
  const uploads: string[] = []
  let snapshotUrl: string | undefined
  const run = { settled: false }
  const controller = new AbortController()
  const result = runAction({
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha: 'a'.repeat(40),
    prompt: 'Review changes.',
    workspaceDir,
    relayToken: 'static-client-token',
    onLog: () => {},
    signal: controller.signal,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (init?.method === 'PUT') {
        const answer = uploads.includes(url) ? 409 : answers[uploads.length] ?? 500
        uploads.push(url)
        if (cancelAfterFirst)
          controller.abort()
        if (answer === 'no answer')
          await new Promise(resolve => setTimeout(resolve, 300_000))
        if (typeof answer === 'string')
          throw new TypeError('fetch failed')
        return new Response('{}', { status: answer })
      }
      snapshotUrl = (JSON.parse(String(init?.body ?? '{}')) as { snapshotUrl?: string }).snapshotUrl
      return new Response('{}', { status: 400 })
    },
  }).finally(() => {
    run.settled = true
  })
  while (!run.settled) {
    await vi.advanceTimersByTimeAsync(1_000)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { result: await result, uploads, snapshotUrl }
}

it.each([
  { answers: [504, 201] },
  { answers: ['network error', 201] },
  { answers: [502, 503, 201] },
] as const)('sends the snapshot again after $answers and reviews the copy that arrived', async ({ answers }) => {
  const { uploads, snapshotUrl } = await review([...answers])
  expect(uploads).toHaveLength(answers.length)
  expect(snapshotUrl).toBe(uploads.at(-1))
})

it('stops after three tries and reports the last answer', async () => {
  const { result, uploads, snapshotUrl } = await review([504, 504, 504, 201])
  expect(uploads).toHaveLength(3)
  expect(snapshotUrl).toBeUndefined()
  expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient', message: 'Relay snapshot upload failed with HTTP 504.' } })
})

it.each([400, 401, 403, 409, 413, 500])('does not repeat a refused upload (HTTP %i)', async (status) => {
  const { result, uploads } = await review([status, 201])
  expect(uploads).toHaveLength(1)
  expect(result._tag).toBe('Err')
})

it('does not send again when the first try used up the time', async () => {
  const { result, uploads } = await review(['no answer', 201])
  expect(uploads).toHaveLength(1)
  expect(result._tag).toBe('Err')
})

it('does not send again after the run is cancelled', async () => {
  const { result, uploads } = await review([504, 201], true)
  expect(uploads).toHaveLength(1)
  expect(result._tag).toBe('Err')
})
