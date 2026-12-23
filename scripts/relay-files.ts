// Lists every file outside relay/ that the relay bundle holds, so a change to one of them deploys the relay.
// Run `pnpm relay:files` to write the list into .github/workflows/deploy-relay.yml.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const WORKFLOW = '.github/workflows/deploy-relay.yml'

function isTypeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node))
    return node.isTypeOnly
  const clause = node.importClause
  if (!clause)
    return false
  const names = clause.namedBindings
  return clause.isTypeOnly
    || (!clause.name && names !== undefined && ts.isNamedImports(names) && names.elements.length > 0 && names.elements.every(name => name.isTypeOnly))
}

/** The files and packages that one file imports at run time. */
function readImports(path: string, code: string): string[] {
  const imports: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && !isTypeOnly(node))
      imports.push((node.moduleSpecifier as ts.StringLiteral).text)
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [target] = node.arguments
      if (!target || !ts.isStringLiteralLike(target))
        throw new Error(`Cannot follow an import in ${path}. Import a fixed path.`)
      imports.push(target.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(path, code, ts.ScriptTarget.Latest))
  return imports
}

export function listRelayFiles(root: string): string[] {
  const relay = join(root, 'relay')
  const pending = readdirSync(relay)
    .filter(name => /^wrangler.*\.jsonc$/.test(name))
    .map(name => /"main":\s*"([^"]+)"/.exec(readFileSync(join(relay, name), 'utf8'))?.[1])
    .filter(entry => entry !== undefined)
    .map(entry => join(relay, entry))
  const seen = new Set<string>()
  while (pending.length > 0) {
    const path = pending.pop()!
    if (seen.has(path))
      continue
    seen.add(path)
    // Reading a missing file stops here with its path.
    const code = readFileSync(path, 'utf8')
    if (/\.[cm]?[jt]s$/.test(path))
      pending.push(...readImports(relative(root, path), code).filter(name => name.startsWith('.')).map(name => join(dirname(path), name)))
  }
  return [...seen].map(path => relative(root, path)).filter(path => !path.startsWith('relay/')).sort()
}

/** Replaces the source files after `relay/**` in each list of paths. */
export function writeWatchList(workflow: string, files: readonly string[]): string {
  const lines = files.map(file => `      - ${file}\n`).join('')
  return workflow.replaceAll(/( {6}- 'relay\/\*\*'\n)(?: {6}- src\/.*\n)*/g, `$1${lines}`)
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const path = join(root, WORKFLOW)
  writeFileSync(path, writeWatchList(readFileSync(path, 'utf8'), listRelayFiles(root)))
}
