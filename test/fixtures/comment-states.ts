import type { FollowedProblem } from '../../src/core/follow.ts'
import type { NotReviewed, ReportedFinding, ReviewLabel, ReviewReport } from '../../src/core/render.ts'
import type { StoredProblem } from '../../src/core/result.ts'
import type { TerminalReview } from '../../src/core/terminal.ts'
import type { ReviewFindingProposal } from '../../src/protocol.ts'
import { agentName, renderNotReviewed, renderReview, renderReviewLabel } from '../../src/core/render.ts'

// Real changes and findings from public pull requests of this project, unless a state says "sample".
const brand = '<a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a>'
const policyUrl = 'https://harlanzw.com/blog/ai-in-open-source'
const repository = 'harlan-zw/pulld'
const run = (id: number) => `https://github.com/${repository}/actions/runs/${id}`
const opus = agentName('claude', 'claude-opus-5-5')!
const label = (extra: Partial<ReviewLabel> = {}) => renderReviewLabel({ brand, agent: opus, runUrl: run(49693563596), policyUrl, ...extra })
const none = { repository, problems: [], possible: [], notes: [] }

const deploy: ReviewFindingProposal = {
  summary: 'After this merges, the website\'s deploy check will fail every time',
  proof: '`deploy-website.yml:99` looks for the old heading `pulldemon / pulld (/raw)`. This change renames it to `Pulldemon /raw`.',
  fix: 'Look for `Pulldemon /raw` on line 99.',
  severity: 'high',
  confidence: 92,
  path: 'website/app/pages/_RawSpecView.vue',
  line: 26,
}
const rows: ReportedFinding = {
  summary: 'exportRows returns before the rows are written',
  proof: 'forEach ignores the promises. A caller that closes the file next loses rows.',
  fix: 'Keep the for...of loop with await, or return Promise.all(rows.map(write)).',
  quote: '  rows.forEach(async row => write(row))',
  severity: 'high',
  confidence: 96,
  path: 'src/export.ts',
  line: 2,
}
const key: ReviewFindingProposal = {
  summary: 'Anyone who can push a branch here can use the App\'s signing key',
  proof: 'A pull request can change the workflow that receives the key. The key also signs in to the App\'s other installations.',
  fix: 'Keep the key in a trusted publisher. Give pull requests a short-lived key for this repository only.',
  severity: 'critical',
  confidence: 90,
  path: '.github/workflows/pulld-review.yml',
  line: 39,
}
const note = (summary: string, path: string, line: number, proof = summary, fix?: string): ReviewFindingProposal => ({ summary, proof, ...(fix ? { fix } : {}), severity: 'medium', confidence: 80, path, line })
const notes = [
  note('A signed brand name is printed without a check for secrets', 'src/review-format.ts', 693, 'The name comes from the license, and the comment prints it as it is.', 'Run it through the same filter as the rest of the comment.'),
  note('Review comments are matched by display name, not by the App\'s login', 'src/publisher/types.ts', 172, 'Two Apps can have the same display name, so one could edit the comment of the other.', 'Compare the login of the App.'),
  note('After you switch Apps, old reviews stay on open pull requests', '.github/workflows/pulld-review.yml', 39, 'The new App cannot edit the comments of the old one.', 'Hide the old comments once.'),
  note('Mentions do not use the new App\'s ID and name', '.github/workflows/pulld-review.yml', 37),
]
function old(finding: ReviewFindingProposal, state: StoredProblem['state'], commit?: string): StoredProblem {
  return { id: 'a'.repeat(64), severity: finding.severity, confidence: finding.confidence, summary: finding.summary, state, ...(commit ? { commit } : {}) }
}

const heading = { ...none, change: 'The site now says Pulldemon everywhere. Commands and file paths stay the same.', headSha: '7aacb9ccad937ae22b22f75d34e7633af71741fd', files: 9 }
const after = { ...heading, headSha: '9a38d07af893ac7a72a2351b871d335cf790ddca', files: 10 }
const app = { ...none, change: 'Reviews now come from one GitHub App with the Pulld name and logo.', headSha: '96dd35df3fecc37aba412dc9cda4d8b4307b0fc9', files: 27 }
const gate = { ...none, change: 'The required check now fails when the `changes` job fails. Before, GitHub counted the skipped job as a pass.', headSha: 'cd83b57818cb599f8a92ddc7f9ca7f3e5f72c682', files: 2 }
const release = {
  ...none,
  repository: 'harlan-zw/harlan-nuxt',
  headSha: '300dad5cefac01f790f79b49b51b29a800af8d4b',
  files: 3,
  change: 'The release workflow now publishes `nuxt-lab` too.',
  read: { path: '.github/workflows/release.yml', line: 77, reason: 'It publishes from CI.' },
}

// Samples. Another reviewer and a person raised these.
const other = (id: number, author: string, problem: string, state: FollowedProblem['state']): FollowedProblem => ({ id: String(id), author, url: `https://github.com/${repository}/pull/175#discussion_r${id}`, path: 'src/export.ts', line: 70, problem, state })
const others = [
  other(1, 'review-bot', 'Two exports can write the same file', 'still there'),
  other(2, 'review-bot', 'A write can erase an edit made while the request arrives', 'gone'),
  other(3, 'octocat', 'The export stays broken after the file is renamed', 'gone'),
  other(4, 'octocat', 'An old timer can clear a new preview', 'cannot tell'),
]

const reviews: Record<string, [ReviewReport, Partial<ReviewLabel>?, { labelFirst?: true, controls?: true, canDismiss?: true, remembers?: true }?]> = {
  'clean': [{ ...none, files: 10, headSha: 'bcba0f8352e52ef1e259e0d98357973255eca457', change: 'A clean patch release now gets a lighter label than a script change. The merge rules stay the same.' }, { runUrl: run(49688425968) }],
  'clean-workflow': [gate, { agent: 'Antigravity', runUrl: run(50933044036) }],
  'clean-passed': [{ ...gate, checks: { state: 'passed' } }],
  'check-failed': [{ ...gate, checks: { state: 'failed', name: 'check / test', url: `${run(50933044036)}/job/1` } }],
  'checks-running': [{ ...gate, checks: { state: 'running' } }],
  'clean-image': [{ ...app, change: 'The App now has a logo.', files: 3, unreadable: ['website/public/logo.png'] }],
  'reviewer-wrote': [{ ...none, headSha: gate.headSha, files: 2, words: 'I could not open `src/big.ts`, so I did not review it.' }],
  'reviewer-asks': [{ ...none, headSha: gate.headSha, files: 1, words: 'No security defects found. Before merging, confirm c3e6139e is the upstream v4.0.2 tag commit and not a commit from a fork.', asksForCheck: true }],
  'program': [{ ...app, change: 'The App now ships its own runner.', files: 3, unreadable: ['tools/run.exe'] }],
  'built-file': [{ ...app, change: 'The Action now waits for a busy machine.', files: 3, built: ['dist/action.mjs'] }],
  'generated-file': [{ ...app, change: 'The Action now waits for a busy machine.', files: 3, built: ['docs/api/openapi.json'] }],
  'already-merged': [{ ...app, change: 'The Action now waits for a busy machine.', files: 31, alreadyMerged: { branch: 'main', files: ['src/cli.ts', 'src/daemon.ts', ...Array.from({ length: 26 }, (_, i) => `src/file-${i}.ts`)] } }],
  'look': [release, { agent: 'Codex', runUrl: 'https://github.com/harlan-zw/harlan-nuxt/actions/runs/48479500883' }],
  'paid-key': [release, { agent: 'Codex', brand: '' }],
  'one-problem': [{ ...heading, problems: [deploy] }],
  'own-account': [{ ...heading, problems: [deploy] }, { runUrl: undefined }, { labelFirst: true }],
  'auto-merge': [{ ...gate, checks: { state: 'passed' }, autoMerge: true }],
  'outside-text': [{ ...gate, textLeftOut: 'The title and description were left out, because renovate[bot] is not in `outsideAuthors`' }],
  'skip-refused': [{ ...gate, skipRefused: 'The author asked to skip this review. A change to `.github/workflows/check.yml` always gets one.' }],
  'one-text': [{ ...none, headSha: gate.headSha, files: 2, prose: 'The change looks right.\n\n- `src/fee.ts:4` The rounding differs from the invoice.' }],
  'no-diff': [{ ...gate, caution: 'It changes `.github/workflows/pulld.yml`. A mistake there can do real harm.' }],
  'uncleared': [{ ...gate, files: 214, partial: { reason: 'The diff is too large to review in full', omittedFiles: ['src/fees.ts'] }, notCleared: true, earlier: [old(key, 'not checked')] }],
  'boxes': [{ ...app, possible: [{ ...key, id: 'b'.repeat(64), confidence: 70 }], notes: notes.map((note, index) => ({ ...note, id: String(index).repeat(64) })) }, { runUrl: run(49583191747) }, { controls: true }],
  'boxes-to-remember': [{ ...app, notes: notes.slice(1, 3).map((note, index) => ({ ...note, id: String(index).repeat(64) })), folded: [{ summary: 'The getter has no "get" in its name', url: 'https://github.com/acme/app/pull/7#issuecomment-1' }, { summary: 'The timer runs twice', url: 'https://github.com/acme/app/pull/9#discussion_r2' }] }, {}, { controls: true, remembers: true }],
  'closed-problem': [{ ...after, closed: ['Closed by octocat, not now: SQL injection in login. See [the thread](https://github.com/acme/app/pull/7#discussion_r103).'] }],
  'answer-lost-twice': [{ ...gate, lostAnswer: ['1 problem could not be read in full: "The log shows the key".', 'One fix could not be read.'] }],
  'text-only': [{ ...none, headSha: gate.headSha, files: 2, checks: { state: 'passed' }, failsCheck: true, lostAnswer: ['The reviewer gave no list of problems.'], prose: 'The change looks right.\n\nThe rounding in `src/fee.ts` differs from the invoice.' }],
  'answer-lost': [{ ...gate, lostAnswer: ['1 problem could not be read in full: "The key is printed in the log".'] }],
  'out-of-time': [{ ...gate, checks: { state: 'passed' }, notCleared: true, lostAnswer: ['The security review did not finish. Time ran out.'], earlier: [old(key, 'not checked')] }],
  'unconfirmed': [{ ...gate, unconfirmed: 'Claude finished, but we could not confirm the result. This was Claude Code 2.1.400.', words: 'I read every file.' }],
  'large-change': [{ ...none, headSha: gate.headSha, files: 40, checks: { state: 'passed' }, partial: { reason: 'We could not confirm that all of it was read. Not read in full: `src/fees.ts`.', isUnproven: true } }],
  'security-stopped': [{ ...gate, change: 'The required check now fails when the `changes` job fails.', checks: { state: 'passed' }, security: { state: 'not finished', cause: 'The machine that runs reviews here is busy.' }, failsCheck: true }],
  'security-not-run': [{ ...app, change: 'The App now signs in with a new key.', security: { state: 'not run', cause: 'A change to `src/auth.ts` needs one, and the App does not run it. So the review check does not pass.' } }],
  'sensitive-path': [{ ...gate, checks: { state: 'passed' }, read: { path: 'src/publisher/review.ts', reason: 'The rules of this repository ask a person to read it.' } }],
  'sure-notes': [{ ...app, notes, heedNotes: true, caution: 'The reviewer is sure about some of them.' }, { agent: 'Codex' }],
  'no-test': [{ ...gate, checks: { state: 'none' } }],
  'checks-unread': [{ ...gate, checks: { state: 'unread' } }],
  'mixed-up': [{ ...app, mixedUp: true, problems: [{ ...rows, unsure: true, unconfirmed: true }, { ...rows, line: 212, unsure: true, unconfirmed: true }] }, { agent: 'Codex' }],
  'security-waits': [{ ...app, securityCheckSkipped: true, problems: [key] }, { agent: 'Codex' }],
  'smaller-left-out': [{ ...gate, checks: { state: 'passed' }, leftOutSmaller: true }],
  'several': [{ ...app, problems: [key], notes }, { agent: 'Codex', runUrl: run(49583191747) }],
  'three-problems': [{ ...app, problems: [
    key,
    { ...key, summary: 'A pull request can be marked ready with no CI', proof: 'The renamed review job counts as passing CI when no check is required.', fix: 'Keep the old job name, or leave the review job out of the CI result.', path: 'src/onboard.ts', line: 161 },
    { ...key, summary: 'Reviews can stop on open pull requests after you switch Apps', proof: 'The new App edits the old App\'s comment. If GitHub refuses, no review is posted.', fix: 'Move the review state to a new comment and retire the old one.', line: 37 },
  ] }, { agent: 'Codex' }],
  'fixed': [{ ...after, earlier: [old(deploy, 'fixed', after.headSha)] }],
  'fixed-one-of-two': [{ ...after, problems: [key], earlier: [{ ...old(deploy, 'fixed', after.headSha), path: deploy.path!, proofLine: 121 }] }],
  'still-open': [{ ...after, problems: [{ ...deploy, unconfirmed: true }] }],
  'still-there': [{ ...after, problems: [{ ...deploy, stillThere: true }] }],
  'lost-problems': [{ ...after, lostBlockers: 2 }],
  'not-checked': [{ ...after, earlier: [old(deploy, 'not checked')], suggestUpdate: true }, {}, { canDismiss: true }],
  'notes-only': [{ ...app, notes, earlier: [old(note('The retry has no test', 'src/retry.ts', 4), 'not raised')] }, { agent: 'Codex' }],
  'others-open': [{ ...app, followed: others }, { agent: 'Codex' }],
  'others-gone': [{ ...app, followed: others.map(problem => ({ ...problem, state: 'gone' as const })) }, { agent: 'Codex' }],
  // Samples. No real review showed these yet.
  'possible': [{ ...gate, possible: [{ ...note('The check may pass when a job is cancelled', '.github/workflows/check.yml', 31), proof: 'A cancelled job is neither a success nor a failure, and the check looks only for failures.', severity: 'high', confidence: 65 }] }],
  'doubt': [{ ...gate, doubt: 'The repository already has this check in `ci.yml`.' }],
  'partial': [{ ...gate, files: 214, partial: { reason: 'It was too large to read in full', omittedFiles: ['pnpm-lock.yaml', 'dist/action.mjs', 'src/locales/de.json', 'src/locales/fr.json'] } }],
}

const waiting = { repository, headSha: 'c980e870db9953862ad3bd75720bdd0770dadb0e', runUrl: run(50630363665) }
const pending: Record<string, NotReviewed> = {
  'reviewing': { state: 'reviewing', files: 2, repository, headSha: gate.headSha, runUrl: run(50933044036) },
  'waiting': { state: 'waiting', ...waiting },
  'limit': { state: 'limit', plan: 'Claude', resets: '24 December at 23:00 UTC', ...waiting },
  'limit-unknown': { state: 'limit', ...waiting },
  'busy': { state: 'busy', ...waiting },
  'paused': { state: 'paused', ...waiting },
  'failed': { state: 'failed', ...waiting },
  'spent': { state: 'spent', ...waiting },
  'kept': { state: 'kept', ...waiting },
  'skipped': { state: 'skipped', cause: 'The pull request has changed since. Its newest commit needs its own review.', ...waiting },
  'declined': { state: 'declined', reason: 'Only a version bump.', ...waiting },
  'declined-app': { state: 'declined', repository, headSha: waiting.headSha },
  'declined-after-problem': { state: 'declined', reason: 'Only docs', blocks: true, last: { result: 'blocked', problems: [old(deploy, 'open')] }, ...waiting },
  'only-docs': { state: 'declined', skippedFor: 'docs', ...waiting },
  'only-docs-app': { state: 'declined', skippedFor: 'docs', repository, headSha: waiting.headSha },
  'failed-tool': { state: 'failed', cause: 'A tool setting of this repository does not work.', blocks: true, ...waiting },
  'github-down': { state: 'failed', cause: 'GitHub could not confirm this pull request.', resets: '15 December at 11:06 UTC', blocks: true, ...waiting },
  'waiting-after-problem': { state: 'waiting', blocks: true, last: { result: 'blocked', problems: [old(deploy, 'open')] }, ...waiting },
  'waiting-without-app': { state: 'waiting', blocks: true, ...waiting },
  'busy-may-merge': { state: 'busy', blocks: true, autoMergeMayBeOn: true, ...waiting },
  'unposted': { state: 'unposted', blocks: true, ...waiting },
  'limit-after-problem': { state: 'limit', effect: 'The last review found a problem, so the review check fails until a review finishes.', blocks: true, ...waiting },
  'failed-check': { state: 'failed', blocks: true, ...waiting },
  'refused': { state: 'failed', remedy: 'No machine that runs reviews here may take this one. Set "agent: auto" in the workflow.', blocks: true, ...waiting },
}

const edits: ReviewReport = { problems: [], possible: [], notes: [], files: 1 }

export const terminalStates: Record<string, TerminalReview> = {
  'one-problem': { report: { ...edits, problems: [rows] }, target: { kind: 'edits' } },
  'clean': { report: edits, target: { kind: 'edits' }, noTest: true },
  'check-failed': { report: { ...gate, checks: { state: 'failed', name: 'check / test', url: `${run(50933044036)}/job/1` } }, target: { kind: 'pull request', number: 214 } },
  'checks-running': { report: { ...gate, checks: { state: 'running' } }, target: { kind: 'pull request', number: 214 } },
  'answer-lost': { report: { ...edits, lostAnswer: ['1 problem could not be read in full: "The key is printed in the log".'], problems: [key] }, target: { kind: 'branch', base: 'main' } },
  'large-change': { report: { ...edits, partial: { reason: 'We could not confirm that all of it was read. Not read in full: `src/fees.ts`.', isUnproven: true } }, target: { kind: 'branch', base: 'main' } },
  'security-waits': { report: { ...app, securityCheckSkipped: true, problems: [key] }, target: { kind: 'pull request', number: 175 } },
  'new-files': { report: { ...edits, leftOutSmaller: true, leftOut: 'Not reviewed: 2 new files. Run git add to include them.' }, target: { kind: 'edits' }, ownReview: true },
  'unconfirmed': { report: { ...edits, unconfirmed: 'Claude finished, but we could not confirm the result. This was Claude Code 2.1.400.', words: 'I read every file and found nothing else.' }, target: { kind: 'branch', base: 'main' }, updateHint: 'To update Pulldemon, run: npm install -g pulldemon@latest' },
  'clean-branch': { report: { ...edits, files: 4, headSha: gate.headSha }, target: { kind: 'branch', base: 'main' } },
  'look': { report: release, target: { kind: 'pull request', number: 267 } },
  'three-problems': { report: { ...app, problems: [key, rows, { summary: 'Two exports can write the same file', proof: 'Both use one fixed name.', severity: 'high', confidence: 90 }] }, target: { kind: 'pull request', number: 175 }, posted: { url: 'https://github.com/harlan-zw/pulld/pull/175#issuecomment-1', updated: true } },
  'still-open': { report: { ...after, problems: [{ ...deploy, unconfirmed: true }], earlier: [{ ...old(key, 'fixed', after.headSha), path: key.path!, proofLine: 160 }] }, target: { kind: 'pull request', number: 193 } },
  'still-there': { report: { ...after, problems: [{ ...deploy, stillThere: true }] }, target: { kind: 'pull request', number: 193 } },
  'others-open': { report: { ...app, followed: others }, target: { kind: 'pull request', number: 175 } },
  'possible': { report: { ...edits, possible: [{ ...rows, confidence: 65 }], notes: [notes[0]!] }, target: { kind: 'edits' } },
  'partial': { report: { ...edits, files: 214, partial: { reason: 'It was too large to read in full', omittedFiles: ['pnpm-lock.yaml'] } }, target: { kind: 'branch', base: 'main' } },
}

export const commentStates: Record<string, string> = {
  ...Object.fromEntries(Object.entries(reviews).map(([name, [report, with_, options]]) => [name, renderReview(report, label(with_), options)])),
  ...Object.fromEntries(Object.entries(pending).map(([name, input]) => [name, renderNotReviewed(input, label({ agent: undefined, runUrl: name === 'reviewing' ? run(50933044036) : undefined }))])),
}
