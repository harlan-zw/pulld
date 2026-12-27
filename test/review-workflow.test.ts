import { readFileSync } from 'node:fs'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'
import { expect, it } from 'vitest'
import { parse } from 'yaml'

const workflow = parse(readFileSync('.github/workflows/pulld.yml', 'utf8'))
const condition = new Parser(new Lexer(workflow.jobs.pulld.if).lex().tokens, ['github', 'inputs', 'vars'], []).parse()

function runsReview(event: object, skipBots?: string, eventName = 'pull_request', app: { variable?: string, input?: string } = { variable: '123' }) {
  const context = {
    github: { repository: 'acme/app', event_name: eventName, event },
    inputs: { 'app-id': app.input },
    vars: { PULLD_RELAY_URL: 'https://relay.example.com', PULLD_SKIP_BOT_PRS: skipBots, PULLD_APP_ID: app.variable },
  }
  return new Evaluator(condition, JSON.parse(JSON.stringify(context), data.reviver)).evaluate().coerceString() === 'true'
}

const pull = { draft: false, head: { repo: { full_name: 'acme/app' } } }
const bot = { login: 'dependabot[bot]', type: 'Bot' }
const person = { login: 'alice', type: 'User' }

it('keeps the review job running when there is no App check to require', () => {
  const event = { action: 'opened', sender: bot, pull_request: { ...pull, user: bot } }
  expect(runsReview(event, 'true', 'pull_request', {})).toBe(true)
  expect(runsReview(event, 'true', 'pull_request', { input: '123' })).toBe(false)
})

it.each(['opened', 'synchronize', 'reopened', 'ready_for_review'])('checks the PR author before assigning a runner on %s', (action) => {
  const event = { action, sender: person, pull_request: { ...pull, user: bot } }
  expect(runsReview(event)).toBe(true)
  expect(runsReview(event, 'false')).toBe(true)
  expect(runsReview(event, 'true')).toBe(false)
  expect(runsReview({ action, sender: bot, pull_request: { ...pull, user: person } }, 'true')).toBe(true)
})

it.each([{ login: 'release-app', type: 'Bot' }, { login: 'renovate[bot]' }])('recognizes $login as a bot', (user) => {
  expect(runsReview({ action: 'opened', pull_request: { ...pull, user } }, 'true')).toBe(false)
})

it('lets a maintainer request a review on a bot pull request', () => {
  const comment = { action: 'created', sender: person, issue: { user: bot, pull_request: {} }, comment: { body: '@pulld review' } }
  expect(runsReview(comment, 'true', 'issue_comment')).toBe(true)
  const labeled = { action: 'labeled', sender: person, pull_request: { ...pull, user: bot }, label: { name: 'pulld:review' } }
  expect(runsReview(labeled, 'true', 'pull_request_target')).toBe(true)
})
