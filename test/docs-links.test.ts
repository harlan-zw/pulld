import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const files = [
  'README.md',
  'relay/README.md',
  ...['docs', 'docs/guides'].flatMap(folder => readdirSync(join(root, folder))
    .filter(file => file.endsWith('.md'))
    .map(file => join(folder, file))),
]

function headingId(heading: string): string {
  return heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-')
}

function brokenLinks(file: string): string[] {
  const text = readFileSync(join(root, file), 'utf8').split(/^```/m).filter((_, index) => index % 2 === 0).join('')
  return [...text.matchAll(/\]\((?!https?:|mailto:)([^)\s#]*)(?:#([^)\s]+))?\)/g)].flatMap(([link, path, anchor]) => {
    const target = path ? join(root, dirname(file), path) : join(root, file)
    if (!existsSync(target))
      return [link]
    if (!anchor || !target.endsWith('.md'))
      return []
    const headings = [...readFileSync(target, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map(match => headingId(match[1]!))
    return headings.includes(anchor) ? [] : [link]
  })
}

it.each(files)('links in %s lead to a real file and heading', (file) => {
  expect(brokenLinks(file)).toEqual([])
})
