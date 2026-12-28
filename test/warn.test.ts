/* eslint-disable no-template-curly-in-string -- GitHub Actions uses the same braces. */
import { describe, expect, it } from 'vitest'
import { fileToRead } from '../src/core/warn.ts'

function diff(path: string, ...lines: string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -10,${lines.length} +10,${lines.length} @@`, ...lines, ''].join('\n')
}

const ci = '.github/workflows/release.yml'

describe('one file that a person should read', () => {
  it.each([
    ['a CI job gets write access', ci, [' permissions:', '-  contents: read', '+  contents: write'], 11, 'It gives CI write access to `contents`.'],
    ['a CI job loses its limits', ci, ['-permissions:', '-  contents: read', ' jobs:'], 10, 'It removes the limits on what CI may do.'],
    ['a CI job gets a new secret', ci, [' env:', '+  NPM_TOKEN: ${{ secrets.NPM_TOKEN }}'], 11, 'It gives CI the secret `NPM_TOKEN`.'],
    ['CI hands over every secret', ci, ['+    secrets: inherit'], 10, 'It gives CI every secret of this repository.'],
    ['strangers can start a job', ci, [' on:', '+  pull_request_target:'], 11, 'People outside this repository can now start this workflow.'],
    ['a check on who may start a job goes away', ci, ['-    if: github.event.pull_request.head.repo.full_name == github.repository', '+    if: always()'], 10, 'It changes who can start this workflow.'],
    ['CI runs code from someone new', ci, ['+      - uses: someone/deploy@v2'], 10, 'It lets CI run code from `someone/deploy`.'],
    ['CI publishes', ci, ['+      - run: pnpm publish --access public'], 10, 'It publishes from CI.'],
    ['sign-in code changes', 'src/auth/session.ts', ['-  cookie.set(id, { httpOnly: true })', '+  cookie.set(id, { httpOnly: false })'], 10, 'It changes how people sign in.'],
    ['a permission check changes', 'src/server/users.ts', ['-  if (!isAdmin(user))', '+  if (!user)'], 10, 'It changes who may do what.'],
    ['signature code changes', 'src/webhook.ts', ['-  return timingSafeEqual(a, b)', '+  return a === b'], 10, 'It changes how something is signed or verified.'],
    ['payment code changes', 'server/api/checkout.post.ts', ['+  const session = await stripe.checkout.sessions.create({ amount })'], 10, 'It changes code that takes payments.'],
    ['a sign-in route changes', 'server/routes/auth/google/callback.get.ts', ['+  const next = getQuery(event).next'], 10, 'It changes how people sign in.'],
    ['an OAuth helper changes', 'relay/src/oauth.ts', ['-  return state === expected', '+  return true'], 10, 'It changes how people sign in.'],
    ['a payment route changes', 'relay/src/license-checkout.ts', ['-  const price = 4900', '+  const price = 0'], 10, 'It changes code that takes payments.'],
    ['a secret has a hyphen', ci, ['+  KEY: ${{ secrets.license-key }}'], 10, 'It gives CI the secret `license-key`.'],
    ['stored data is dropped', 'db/migrations/0004.sql', ['+ALTER TABLE users DROP COLUMN email;'], 10, 'It deletes stored data.'],
    ['stored data is rewritten', 'db/migrations/0005.sql', ['+UPDATE users SET plan = \'free\';'], 10, 'It rewrites stored data.'],
    ['a script runs on install', 'package.json', [' "scripts": {', '+    "postinstall": "node setup.mjs",'], 11, 'It adds a script that runs on install.'],
    ['a dependency may run its install script', 'pnpm-workspace.yaml', [' onlyBuiltDependencies:', '+  - sharp'], 11, 'It lets a package run a script on install.'],
  ])('warns when %s', (_, path, lines, line, reason) => {
    expect(fileToRead(diff(path, ...lines))).toEqual({ path, line, reason })
  })

  it.each([
    ['a workflow changes a plain step', ci, ['-      - run: grep -q "old heading"', '+      - run: grep -q "new heading"']],
    ['a workflow job waits for another', ci, ['-    needs: [test]', '+    needs: [changes, test]', '+    if: always()']],
    ['CI gets read access', ci, [' permissions:', '+  contents: read']],
    ['a job uses the built-in token', ci, ['+  GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}']],
    ['a known action moves to a new version', ci, ['-      - uses: someone/deploy@v2', '+      - uses: someone/deploy@v3']],
    ['CI uses an action from GitHub', ci, ['+      - uses: actions/checkout@v5']],
    ['a secret only moves', ci, ['-  TOKEN: ${{ secrets.NPM_TOKEN }}', '   A: 1', '+    TOKEN: ${{ secrets.NPM_TOKEN }}']],
    ['a workflow comment changes', ci, ['-  # permissions: write-all', '+  # pull_request_target is off']],
    ['sign-in code gets a comment', 'src/auth/session.ts', ['+// The cookie ends the session after an hour.']],
    ['sign-in code is only indented again', 'src/auth/session.ts', ['-  cookie.set(id)', '+    cookie.set(id)']],
    ['a sign-in test changes', 'test/auth/session.test.ts', ['+  expect(isAdmin(user)).toBe(false)']],
    ['a workflow adds a check on who may start it', ci, ['+    if: github.event.pull_request.head.repo.full_name == github.repository']],
    ['a page keeps a setting in a cookie', 'app/components/Sidebar.vue', ['+const open = useCookie(\'sidebar\', { sameSite: \'lax\' })']],
    ['a sign-in page looks different', 'app/pages/login.vue', ['-<UButton size="md">', '+<UButton size="lg">']],
    ['sign-in code only moves an import', 'src/auth/session.ts', ['-import { a } from \'./a.ts\'', '+import { a } from \'./b.ts\'']],
    ['a file is about Git, not money', 'src/git-checkout.ts', ['+  return run([\'checkout\', ref])']],
    ['the docs mention a secret', 'docs/release.md', ['+Set `secrets.NPM_TOKEN` and run `pnpm publish`.']],
    ['the app deletes a row on request', 'src/users.ts', ['+  await db.run(\'DELETE FROM sessions WHERE id = ?\', id)']],
    ['a migration adds a column', 'db/migrations/0006.sql', ['+ALTER TABLE users ADD COLUMN name text;']],
    ['a normal script is added', 'package.json', [' "scripts": {', '+    "lint": "eslint .",']],
    ['generated code changes', 'dist/action.mjs', ['+  return timingSafeEqual(a, b)']],
  ])('stays quiet when %s', (_, path, lines) => {
    expect(fileToRead(diff(path, ...lines))).toBeUndefined()
  })

  it('names one file, and puts CI first', () => {
    expect(fileToRead(diff('src/webhook.ts', '-  timingSafeEqual(a, b)') + diff(ci, '+  id-token: write'))?.path).toBe(ci)
  })
})
