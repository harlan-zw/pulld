import { existsSync, globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/** Checks every link in the built site that a visitor could follow without leaving us. */
const output = join(import.meta.dirname, '../.output/public')
const repository = join(import.meta.dirname, '../..')
const pages = globSync('**/*.html', { cwd: output })
const broken = new Set<string>()

for (const page of pages) {
  const html = readFileSync(join(output, page), 'utf8')
  for (const [, href] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
    const inRepository = /^https:\/\/github\.com\/harlan-zw\/pulld\/(?:blob|tree|edit)\/main\/([^#]+)/.exec(href!)
    if (inRepository) {
      if (!existsSync(join(repository, inRepository[1]!)))
        broken.add(`${page} links to ${href}, but the repository has no such file.`)
      continue
    }
    if (!/^[/#]/.test(href!))
      continue
    const [path, id] = href!.split('#')
    const target = path ? join(output, path, path.endsWith('/') ? 'index.html' : '') : join(output, page)
    if (!existsSync(target))
      broken.add(`${page} links to ${href}, which does not exist.`)
    else if (id && target.endsWith('.html') && !readFileSync(target, 'utf8').includes(`id="${id}"`))
      broken.add(`${page} links to ${href}, but that page has no such heading.`)
  }
}

for (const problem of broken)
  console.error(problem)
console.log(`Checked the links on ${pages.length} pages.`)
process.exitCode = broken.size > 0 ? 1 : 0
