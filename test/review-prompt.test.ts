import { describe, expect, it } from 'vitest'
import { parseProposalsFromText } from '../src/drivers/proposals.ts'
import { buildFourAxisClassifierPrompt } from '../src/presets/index.ts'
import { buildLocalReviewPrompt, LOCAL_REVIEW_SYSTEM_PROMPT } from '../src/review-prompt.ts'

const prompt = buildLocalReviewPrompt({
  prNumber: 42,
  prTitle: 'Add check-in',
  prBody: 'Staff scan a code.',
  instructions: 'Check token expiry.',
  rules: [{ name: 'AGENTS.md', content: 'Await every query.' }],
})

describe('the local review prompt', () => {
  it('carries what the repository and the pull request say', () => {
    for (const text of ['Add check-in', 'Staff scan a code.', 'Check token expiry.', '--- AGENTS.md ---\nAwait every query.'])
      expect(prompt).toContain(text)
  })

  it('shows an answer form that Pulldemon itself accepts', () => {
    const filled = prompt.replace('high or medium', 'high')
    expect(parseProposalsFromText(filled, ['post_review'])).toMatchObject({ _tag: 'Extracted', proposals: [{ prNumber: 42, findings: [{ severity: 'high', confidence: 80, line: 12 }] }] })
  })

  it('shows the classification form only to a repository that needs it, and accepts it when filled in', () => {
    expect(prompt).not.toContain('classification')
    const filled = buildLocalReviewPrompt({ prNumber: 42, rules: [], classifierInstruction: buildFourAxisClassifierPrompt(undefined, { mode: 'enforce' }) })
      .replace('high or medium', 'high')
      .replace('low, medium or high', 'low')
      .replace('preserved, concern or violated', 'preserved')
    expect(parseProposalsFromText(filled, ['post_review'])).toMatchObject({ _tag: 'Extracted', proposals: [{ classification: { risk: { level: 'low' }, architecture: { status: 'preserved' }, decisions: { needsHuman: false } } }] })
  })

  it('never asks the agent to score the change or its own findings', () => {
    expect(`${LOCAL_REVIEW_SYSTEM_PROMPT}\n${prompt}`).not.toMatch(/valueSignals|visionFit|scopeFit|worth|0 to 100|0-100|speculative|inflation/i)
  })
})
