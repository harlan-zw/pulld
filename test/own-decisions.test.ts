import type { Note, Route } from './fixtures/thread-github.ts'
import { describe, expect, it } from 'vitest'
import { extractReviewedBaseRef, extractReviewedSha, findingFingerprint, formatDismissedMarker } from '../src/review-format.ts'
import { firstLine } from './fixtures/one-answer.ts'
import { finding, JOB_TOKEN, ROUTES, threadGitHub } from './fixtures/thread-github.ts'

const fees = finding('Fees are wrong')
const mark = formatDismissedMarker(findingFingerprint(fees))
const OPEN = '🔴 Fix 1 problem before you merge.'
const CLOSED = '🟡 Please check 1 closed problem. No other problems found.'
const APP = { login: 'pulld-bot[bot]', type: 'Bot' }

async function start(route: Route, bot = APP) {
  const github = threadGitHub(route, bot)
  await github.review({ findings: [fees] })
  /** The review after somebody wrote a comment. */
  const after = async (body: string, user: Note['user']) => {
    github.note(body)
    Object.assign(github.state.notes.at(-1)!, { user })
    return firstLine((await github.review({ findings: [fees] })).comment)
  }
  return { github, after }
}

describe.each(ROUTES)('a comment that closes a problem (%s)', (route) => {
  it('counts when it is our own answer to a box', async () => {
    const { after } = await start(route)
    expect(await after(`${mark}\n⚪ **Dismissed**`, APP)).toBe(CLOSED)
  })

  it.each([
    ['another workflow wrote it', `${mark}\n⚪ **Dismissed**`, JOB_TOKEN],
    ['another App wrote it', `${mark}\n⚪ **Dismissed**`, { login: 'other-app[bot]', type: 'Bot' }],
    ['the mark stands inside our text', `Preview is ready.\n${mark}`, APP],
    ['the mark is a part of the first line', `Preview of "${mark}"`, APP],
  ])('does not count when %s', async (_, body, user) => {
    const { after } = await start(route)
    expect(await after(body, user)).toBe(OPEN)
  })
})

describe('without a GitHub App', () => {
  it('counts the answer of the job token, and no mark inside a text', async () => {
    const { after } = await start('GitHub Actions', JOB_TOKEN)
    expect(await after(`Preview of "${mark}"`, JOB_TOKEN)).toBe(OPEN)
    expect(await after(`${mark}\n⚪ **Dismissed**`, JOB_TOKEN)).toBe(CLOSED)
  })
})

it('counts our own answer when the settings give the bot another name', async () => {
  const { github } = await start('GitHub Actions', JOB_TOKEN)
  github.note(`${mark}\n⚪ **Dismissed**`)
  const { comment } = await github.review({ findings: [fees] }, 7, { identity: { actorLogin: 'Acme Reviewer' } })
  expect(comment).not.toContain('Fees are wrong')
})

it('reads reviewed commit and base only from the leading markers', () => {
  const sha = 'a'.repeat(40)
  const header = `<!-- pulld:overview:pr-7 -->\n<!-- pulld:reviewed-sha:${sha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`
  expect(extractReviewedSha(header)).toBe(sha)
  expect(extractReviewedBaseRef(header)).toBe('main')
  const quoted = `<!-- pulld:overview:pr-7 -->\n🟡 **Partial**\n\nQuoted:\n<!-- pulld:reviewed-sha:${sha} -->\n<!-- pulld:reviewed-base:main -->`
  expect(extractReviewedSha(quoted)).toBeUndefined()
  expect(extractReviewedBaseRef(quoted)).toBeUndefined()
})
