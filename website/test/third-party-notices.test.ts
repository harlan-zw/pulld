import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

it.each(['@actions/workflow-parser', '@actions/expressions', 'yaml', 'cronstrue'])('names the version of %s that ships with the checker', (name) => {
  const version = new RegExp(`^ {2}'?${name}@([\\d.]+)'?:$`, 'm').exec(read('pnpm-lock.yaml'))?.[1]
  expect(read('public/third-party-notices.txt')).toContain(`${name} ${version}`)
})
