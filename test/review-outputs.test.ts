import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { reviewOutputs } from '../src/action/review-outputs.ts'
import { err, ok } from '../src/types.ts'

it('passes every output from the reporting step to both GitHub entry points', () => {
  const action = parse(readFileSync('action.yml', 'utf8'))
  const workflow = parse(readFileSync('.github/workflows/pulld.yml', 'utf8'))
  const job = workflow.jobs.pulld
  const outputs = reviewOutputs(err({ _tag: 'Permanent', message: 'unavailable' }))
  expect(outputs).toMatchObject({ 'review-status': 'incomplete', 'blocking-count': '', 'review-verdict': '' })
  for (const key of Object.keys(outputs)) {
    const stepOutput = `\${{ steps.review.outputs.${key} }}`
    expect(action.outputs[key].value).toBe(stepOutput)
    expect(job.outputs[key]).toBe(stepOutput)
    expect(workflow.on.workflow_call.outputs[key].value).toBe(`\${{ jobs.pulld.outputs.${key} }}`)
  }
  for (const steps of [action.runs.steps, job.steps])
    expect(steps).toContainEqual(expect.objectContaining({ id: 'review', name: 'Run Pulld Action' }))
})

it.each(['failed', 'cancelled', 'neutral'] as const)('withholds a clean result when a run ends %s', (status) => {
  const output = reviewOutputs(ok({
    jobId: 'job',
    status,
    shouldFail: false,
    published: [],
    proposals: [],
    verifyRounds: [],
    review: { status: 'completed', sha: 'a'.repeat(40), verdict: 'ready', blockingCount: 0 },
  }))
  expect(output).toMatchObject({ 'review-status': 'incomplete', 'review-verdict': '', 'blocking-count': '' })
})
