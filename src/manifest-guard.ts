/**
 * Semantic supply-chain guards for automated patch proposals modifying package manifests
 * (`package.json`, `package.{yaml,yml,json5}`, `pnpm-workspace.yaml`) or `pnpm-lock.yaml`.
 */
import { posix as posixPath } from 'node:path'
import {
  isAlias,
  isNode,
  isPair,
  isScalar,
  parseAllDocuments,
  parse as parseYaml,
  visit,
} from 'yaml'

export interface ManifestGuardOptions {
  /** When true, permits added or modified `scripts` entries in `package.json`. Defaults to false. */
  allowScriptsChange?: boolean
  /**
   * Maps baseline workspace importer directory paths (relative to the lockfile directory, e.g.
   * `packages/shared`) to their lowercase `package.json` `name`. Required to validate newly added
   * `workspace:` links in `pnpm-lock.yaml`.
   */
  workspacePackageNames?: ReadonlyMap<string, string>
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
interface JsonObject { [key: string]: Json }

const GUARDED_MANIFEST_BASENAMES = new Set([
  'package.json',
  'package.yaml',
  'package.yml',
  'package.json5',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
])

/**
 * Safe registry or workspace version specifier: semver range, dist-tag, `catalog:*`,
 * `workspace:*`/`workspace:^`/`workspace:~` (without path slashes), or `npm:` alias of one.
 */
const REGISTRY_SPECIFIER = /^(?:catalog:[\w.-]*|workspace:[\w.*^~<>=-]+|(?:npm:(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*@)?[\w.*+^~<>=| -]+)$/i
const TARBALL_SUFFIX = /\.(?:tgz|tar\.gz|tar)$/i
const PACKAGE_MANAGER_SPEC = /^([a-z]+)@\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.]+)?$/i

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const PROTECTED_PACKAGE_TOP_KEYS = [
  'patchedDependencies',
  'onlyBuiltDependencies',
  'ignoredBuiltDependencies',
  'neverBuiltDependencies',
  'allowBuilds',
  'dependenciesMeta',
] as const

const NON_CANONICAL_YAML: ReadonlyArray<[RegExp, string]> = [
  [/\uFEFF/, 'a byte order mark (BOM)'],
  [/\r(?!\n)/, 'a lone carriage return (\\r)'],
  [/[\uFFFD\uD800-\uDFFF]/u, 'invalid UTF-8 bytes'],
  [/\t/, 'a tab character'],
  [/[\u0085\u2028\u2029]/, 'a Unicode line or paragraph separator'],
  // eslint-disable-next-line no-control-regex
  [/[\u0000-\u0008\v\f\u000E-\u001F\u007F-\u0084\u0086-\u009F]/, 'a control character'],
  [/^%/m, 'a YAML directive (%)'],
]

const NON_REGISTRY_LOCK_LINE = /(?:^|[:@{]\s*)['"]?(?:link|file|portal|git|git\+[a-z]+|github|gitlab|bitbucket|https?):(?!\s|$)|[{,]\s*(?:tarball|directory|repo|commit):|\btype:\s*['"]?(?:git|directory)\b/i
const DEPRECATED_KEY = /^(\s*)deprecated:/
const PACKAGE_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies'] as const

function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b)
    return true
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]))
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
  }
  return false
}

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

function aliasTarget(specifier: unknown): string | null {
  if (typeof specifier !== 'string')
    return null
  const match = /^npm:(@?[^@]+)@/i.exec(specifier)
  return match ? match[1]!.toLowerCase() : null
}

function entryPackage(key: string): string {
  const last = key.slice(key.lastIndexOf('>') + 1)
  const at = last.indexOf('@', 1)
  return (at === -1 ? last : last.slice(0, at)).toLowerCase()
}

function installedPackage(key: string, specifier: unknown): string {
  return aliasTarget(specifier) ?? entryPackage(key)
}

function isSafeRegistrySpecifier(specifier: unknown): specifier is string {
  if (typeof specifier !== 'string')
    return false
  const trimmed = specifier.trim()
  if (trimmed.length === 0 || TARBALL_SUFFIX.test(trimmed))
    return false
  return REGISTRY_SPECIFIER.test(trimmed)
}

function checkSpecifierMap(
  where: string,
  before: unknown,
  after: unknown,
  options: { allowNestedObjects?: boolean, allowRemovals?: boolean } = {},
): string[] {
  const allowNestedObjects = options.allowNestedObjects ?? false
  const allowRemovals = options.allowRemovals ?? true
  const old = isObject(before) ? before : {}
  const problems: string[] = []
  if (after === undefined) {
    if (!allowRemovals) {
      for (const name of Object.keys(old))
        problems.push(`${where}.${name} removes existing override`)
    }
    return problems
  }
  if (!isObject(after))
    return [`${where} is not an object`]
  if (!allowRemovals) {
    for (const name of Object.keys(old)) {
      if (!Object.hasOwn(after, name))
        problems.push(`${where}.${name} removes existing override`)
    }
  }
  for (const [name, specifier] of Object.entries(after)) {
    if (Object.hasOwn(old, name) && deepEqual(old[name], specifier))
      continue
    if (allowNestedObjects && isObject(specifier)) {
      const normalizedOld = typeof old[name] === 'string' ? { '.': old[name] } : old[name]
      problems.push(...checkSpecifierMap(`${where}.${name}`, normalizedOld, specifier, { allowNestedObjects: true, allowRemovals }))
      continue
    }
    if (allowNestedObjects && isObject(old[name])) {
      const oldNested = old[name]
      if (!allowRemovals) {
        for (const subKey of Object.keys(oldNested)) {
          if (subKey !== '.')
            problems.push(`${where}.${name}.${subKey} removes existing override`)
        }
      }
      if (!isSafeRegistrySpecifier(specifier)) {
        problems.push(`${where}.${name} adds untrusted non-registry specifier ${show(specifier)}`)
        continue
      }
      const expectedPkg = Object.hasOwn(oldNested, '.') ? installedPackage(name, oldNested['.']) : entryPackage(name)
      const actualPkg = installedPackage(name, specifier)
      if (actualPkg !== expectedPkg)
        problems.push(`${where}.${name} swaps package from ${show(expectedPkg)} to ${show(actualPkg)} via ${show(specifier)}`)
      continue
    }
    if (!isSafeRegistrySpecifier(specifier)) {
      problems.push(`${where}.${name} adds untrusted non-registry specifier ${show(specifier)}`)
      continue
    }
    const expectedPkg = Object.hasOwn(old, name) ? installedPackage(name, old[name]) : entryPackage(name)
    const actualPkg = installedPackage(name, specifier)
    if (actualPkg !== expectedPkg) {
      problems.push(`${where}.${name} swaps package from ${show(expectedPkg)} to ${show(actualPkg)} via ${show(specifier)}`)
    }
  }
  return problems
}

function isMergeKey(value: unknown): boolean {
  return value === '<<' || (typeof value === 'symbol' && value.description === '<<')
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  }
  catch {
    return undefined
  }
}

function parseYamlSafe(text: string): unknown {
  try {
    return parseYaml(text) ?? {}
  }
  catch {
    return undefined
  }
}

function parseLockfileDocs(text: string): JsonObject[] {
  try {
    const documents = parseAllDocuments(text)
    if (!Array.isArray(documents) || documents.some(doc => doc.errors.length > 0))
      return []
    const parsed = documents.map(doc => doc.toJS() as unknown)
    return parsed.every(isObject) ? parsed : []
  }
  catch {
    return []
  }
}

/** True when `filePath` is a manifest or lockfile covered by semantic supply-chain guards. */
export function isGuardedManifestPath(filePath: string): boolean {
  return GUARDED_MANIFEST_BASENAMES.has(basename(filePath))
}

/**
 * Rejects hazardous YAML constructs that trigger JS `yaml` vs pnpm 12 `saphyr` parser differentials
 * (BOM, lone `\r`, invalid UTF-8, tabs/control chars, directives, merge keys `<<`, anchors `&`,
 * aliases `*`, explicit tags, and non-scalar mapping keys).
 */
export function checkHazardousYaml(filePath: string, content: string): string[] {
  const problems: string[] = []
  for (const [pattern, what] of NON_CANONICAL_YAML) {
    const match = pattern.exec(content)
    if (match) {
      const line = content.slice(0, match.index).split('\n').length
      problems.push(`${filePath}:${line}: contains ${what}`)
    }
  }
  if (problems.length > 0)
    return problems

  const documents = parseAllDocuments(content)
  if (!Array.isArray(documents) || documents.some(doc => doc.errors.length > 0))
    return [`${filePath}: does not parse as valid YAML`]

  const astProblems = new Set<string>()
  for (const document of documents) {
    const directives = document.directives
    const yamlDir = directives?.yaml
    const tags = directives?.tags
    if (
      yamlDir?.explicit
      || (yamlDir?.version !== undefined && yamlDir.version !== '1.2')
      || Object.keys(tags ?? {}).some(tag => tag !== '!!')
    ) {
      astProblems.add(`${filePath}: contains a YAML directive`)
    }
    visit(document, (_key, node) => {
      if (isAlias(node)) {
        astProblems.add(`${filePath}: uses a YAML alias (*${node.source})`)
      }
      else if (isPair(node)) {
        if (!isScalar(node.key))
          astProblems.add(`${filePath}: has a non-scalar YAML mapping key`)
        else if (isMergeKey(node.key.value))
          astProblems.add(`${filePath}: uses a YAML merge key (<<)`)
      }
      else if (isNode(node) && node.anchor) {
        astProblems.add(`${filePath}: uses a YAML anchor (&${node.anchor})`)
      }
      if (isNode(node) && !isAlias(node) && node.tag)
        astProblems.add(`${filePath}: uses a YAML tag (${node.tag})`)
    })
  }
  return [...astProblems]
}

function checkManifestObjectChange(
  filePath: string,
  oldObj: JsonObject,
  nextObj: JsonObject,
  options: ManifestGuardOptions,
): string[] {
  const problems: string[] = []

  for (const field of DEPENDENCY_FIELDS) {
    if (!deepEqual(oldObj[field], nextObj[field]))
      problems.push(...checkSpecifierMap(`${filePath}: ${field}`, oldObj[field], nextObj[field]))
  }

  for (const field of ['overrides', 'resolutions'] as const) {
    if (!deepEqual(oldObj[field], nextObj[field])) {
      problems.push(
        ...checkSpecifierMap(`${filePath}: ${field}`, oldObj[field], nextObj[field], {
          allowNestedObjects: field === 'overrides',
          allowRemovals: false,
        }),
      )
    }
  }

  if (!options.allowScriptsChange && !deepEqual(oldObj.scripts, nextObj.scripts)) {
    const oldScripts = isObject(oldObj.scripts) ? oldObj.scripts : {}
    const nextScripts = isObject(nextObj.scripts) ? nextObj.scripts : {}
    const changedKeys = [...new Set([...Object.keys(oldScripts), ...Object.keys(nextScripts)])]
      .filter(k => !deepEqual(oldScripts[k], nextScripts[k]))
    const detail = changedKeys.length > 0 ? ` (${changedKeys.join(', ')})` : ''
    problems.push(`${filePath}: modifies \`scripts\`${detail}`)
  }

  for (const key of PROTECTED_PACKAGE_TOP_KEYS) {
    if (!deepEqual(oldObj[key], nextObj[key]))
      problems.push(`${filePath}: modifies \`${key}\``)
  }

  if (!deepEqual(oldObj.pnpm, nextObj.pnpm)) {
    if (nextObj.pnpm !== undefined && !isObject(nextObj.pnpm)) {
      problems.push(`${filePath}: \`pnpm\` is not an object`)
    }
    else {
      const oldPnpm = isObject(oldObj.pnpm) ? oldObj.pnpm : {}
      const nextPnpm = isObject(nextObj.pnpm) ? nextObj.pnpm : {}
      if (!deepEqual(oldPnpm.overrides, nextPnpm.overrides))
        problems.push(...checkSpecifierMap(`${filePath}: pnpm.overrides`, oldPnpm.overrides, nextPnpm.overrides, { allowRemovals: false }))
      for (const subKey of new Set([...Object.keys(oldPnpm), ...Object.keys(nextPnpm)])) {
        if (subKey === 'overrides')
          continue
        if (!deepEqual(oldPnpm[subKey], nextPnpm[subKey]))
          problems.push(`${filePath}: modifies \`pnpm.${subKey}\``)
      }
    }
  }

  if (!deepEqual(oldObj.packageManager, nextObj.packageManager) && nextObj.packageManager !== undefined) {
    const oldMgr = typeof oldObj.packageManager === 'string' ? PACKAGE_MANAGER_SPEC.exec(oldObj.packageManager)?.[1] : undefined
    const nextMgr = typeof nextObj.packageManager === 'string' ? PACKAGE_MANAGER_SPEC.exec(nextObj.packageManager)?.[1] : undefined
    if (!nextMgr || (oldMgr !== undefined && nextMgr !== oldMgr))
      problems.push(`${filePath}: packageManager ${show(nextObj.packageManager)} is not a valid package manager version`)
  }

  return problems
}

export function checkPackageJsonChange(
  filePath: string,
  before: string | null,
  after: string | null,
  options: ManifestGuardOptions = {},
): string[] {
  if (after === null) {
    if (before === null)
      return []
    const old = parseJson(before)
    if (!isObject(old))
      return [`${filePath}: deleting unparseable package.json is blocked`]
    return checkManifestObjectChange(filePath, old, {}, options)
  }
  const old = before === null ? {} : parseJson(before)
  const next = parseJson(after)
  if (!isObject(old) || !isObject(next))
    return [`${filePath}: is not a valid JSON object`]
  return checkManifestObjectChange(filePath, old, next, options)
}

export function checkWorkspaceYamlChange(
  filePath: string,
  before: string | null,
  after: string | null,
): string[] {
  if (after === null) {
    if (before === null)
      return []
    return [`${filePath}: deleting pnpm-workspace.yaml is blocked`]
  }
  const yamlProblems = checkHazardousYaml(filePath, after)
  if (yamlProblems.length > 0)
    return yamlProblems

  const docs = parseAllDocuments(after)
  if (docs.length > 1)
    return [`${filePath}: contains multiple YAML documents`]
  const newMap = docs.length === 0 ? {} : (docs[0]!.toJS() ?? {})
  const oldMap = before === null ? {} : parseYamlSafe(before)
  if (!isObject(oldMap) || !isObject(newMap))
    return [`${filePath}: is not a YAML mapping`]

  const problems: string[] = []
  for (const key of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) {
    if (deepEqual(oldMap[key], newMap[key]))
      continue
    if (key === 'catalog' || key === 'overrides') {
      problems.push(...checkSpecifierMap(`${filePath}: ${key}`, oldMap[key], newMap[key], { allowRemovals: key !== 'overrides' }))
    }
    else if (key === 'catalogs') {
      const oldCatalogs = isObject(oldMap.catalogs) ? oldMap.catalogs : {}
      const newCatalogs = newMap.catalogs
      if (newCatalogs === undefined)
        continue
      if (!isObject(newCatalogs)) {
        problems.push(`${filePath}: catalogs is not a mapping`)
        continue
      }
      for (const [catalogName, catalog] of Object.entries(newCatalogs))
        problems.push(...checkSpecifierMap(`${filePath}: catalogs.${catalogName}`, oldCatalogs[catalogName], catalog))
    }
    else {
      problems.push(`${filePath}: modifies \`${key}\``)
    }
  }
  return problems
}

function resolvedLockfilePackage(name: string, version: Json | undefined): string | null {
  if (typeof version !== 'string')
    return null
  const aliasMatch = /^\/?(@[^@/()]+\/[^@/()]+|[^@/()]+)@\d+\.\d+\.\d+/.exec(version)
  if (aliasMatch)
    return aliasMatch[1]!.toLowerCase()
  if (/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?(?:\(|$)/i.test(version))
    return name.toLowerCase()
  return null
}

function expectedLockfilePackage(doc: JsonObject, key: string, specifier: Json | undefined): string | null {
  const name = key.toLowerCase()
  if (typeof specifier !== 'string')
    return null
  let target = aliasTarget(specifier)
  if (target === null && specifier.startsWith('catalog:')) {
    const catalogs = isObject(doc.catalogs) ? doc.catalogs : {}
    const catalog = catalogs[specifier.slice('catalog:'.length) || 'default']
    const entry = isObject(catalog) ? catalog[key] : undefined
    if (!isObject(entry))
      return null
    target = aliasTarget(entry.specifier)
  }
  if (target === null && isObject(doc.overrides)) {
    for (const [selector, value] of Object.entries(doc.overrides)) {
      if (!selector.includes('>') && entryPackage(selector) === name)
        target = aliasTarget(value) ?? target
    }
  }
  return target ?? name
}

function* lockfileImporterEntries(docs: readonly JsonObject[]): Generator<[string, string, Json, JsonObject]> {
  for (const [index, doc] of docs.entries()) {
    if (!isObject(doc.importers))
      continue
    for (const [importer, fields] of Object.entries(doc.importers)) {
      if (!isObject(fields))
        continue
      for (const [field, deps] of Object.entries(fields)) {
        if (!isObject(deps))
          continue
        for (const [key, entry] of Object.entries(deps))
          yield [JSON.stringify([index, importer, field, key]), key, entry, doc]
      }
    }
  }
}

function lockfileEntryParentPackage(entryKey: string): string {
  const withoutLeadingSlash = entryKey.startsWith('/') ? entryKey.slice(1) : entryKey
  const parenIdx = withoutLeadingSlash.indexOf('(')
  const base = parenIdx === -1 ? withoutLeadingSlash : withoutLeadingSlash.slice(0, parenIdx)
  const atIdx = base.indexOf('@', 1)
  return (atIdx === -1 ? base : base.slice(0, atIdx)).toLowerCase()
}

interface LockfileDependencyEdge {
  where: string
  section: 'packages' | 'snapshots'
  entryKey: string | null
  parentPkg: string | null
  field: string | null
  name: string | null
  version: Json
}

function* lockfilePackageDependencies(docs: readonly JsonObject[]): Generator<LockfileDependencyEdge> {
  for (const doc of docs) {
    for (const section of ['packages', 'snapshots'] as const) {
      const entries = doc[section]
      if (entries === undefined || entries === null)
        continue
      if (!isObject(entries)) {
        yield { where: section, section, entryKey: null, parentPkg: null, field: null, name: null, version: entries }
        continue
      }
      for (const [key, entry] of Object.entries(entries)) {
        if (entry === null)
          continue
        if (!isObject(entry)) {
          yield { where: `${section}.${key}`, section, entryKey: key, parentPkg: null, field: null, name: null, version: entry }
          continue
        }
        const parentPkg = lockfileEntryParentPackage(key)
        for (const field of PACKAGE_DEPENDENCY_FIELDS) {
          const deps = entry[field]
          if (deps === undefined)
            continue
          if (!isObject(deps)) {
            yield { where: `${section}.${key}.${field}`, section, entryKey: key, parentPkg, field, name: null, version: deps }
            continue
          }
          for (const [name, version] of Object.entries(deps))
            yield { where: `${section}.${key}.${field}.${name}`, section, entryKey: key, parentPkg, field, name, version }
        }
      }
    }
  }
}

function resolveWorkspaceLinkTarget(importer: string, version: string): string | null {
  if (!/^link:(?!\/)/i.test(version))
    return null
  const relTarget = version.slice('link:'.length)
  if (relTarget.length === 0 || relTarget.includes('\\'))
    return null
  const normalizedImporter = importer === '.' ? '' : importer.replace(/\\/g, '/')
  const resolved = posixPath.normalize(normalizedImporter ? posixPath.join(normalizedImporter, relTarget) : relTarget)
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/'))
    return null
  return resolved === '' ? '.' : resolved
}

function lockfileSnapshotAndPackageKeys(depName: string, version: string): { snapshotKey: string, packageKey: string } | null {
  if (/^\/?(?:@[^@/()]+\/[^@/()]+|[^@/()]+)@\d+\.\d+\.\d+/.test(version)) {
    const snapshotKey = version.startsWith('/') ? version.slice(1) : version
    const parenIdx = snapshotKey.indexOf('(')
    const packageKey = parenIdx === -1 ? snapshotKey : snapshotKey.slice(0, parenIdx)
    return { snapshotKey, packageKey }
  }
  if (/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?(?:\(|$)/i.test(version)) {
    const snapshotKey = `${depName}@${version}`
    const parenIdx = snapshotKey.indexOf('(')
    const packageKey = parenIdx === -1 ? snapshotKey : snapshotKey.slice(0, parenIdx)
    return { snapshotKey, packageKey }
  }
  return null
}

function lockfileHasKey(keys: ReadonlySet<string>, key: string): boolean {
  return keys.has(key) || keys.has(`/${key}`)
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

/** Extracts all workspace importer keys listed in a baseline `pnpm-lock.yaml`. */
export function extractLockfileBaselineImporters(lockfileContent: string | null): string[] {
  if (lockfileContent === null)
    return []
  const importers = new Set<string>()
  for (const doc of parseLockfileDocs(lockfileContent)) {
    if (isObject(doc.importers)) {
      for (const importer of Object.keys(doc.importers))
        importers.add(importer)
    }
  }
  return [...importers]
}

export function checkLockfileChange(
  filePath: string,
  before: string | null,
  after: string | null,
  options: ManifestGuardOptions = {},
): string[] {
  if (after === null) {
    if (before === null)
      return []
    return [`${filePath}: deleting pnpm-lock.yaml is blocked`]
  }
  const yamlProblems = checkHazardousYaml(filePath, after)
  if (yamlProblems.length > 0)
    return yamlProblems

  const rawDocs = parseAllDocuments(after).map(doc => doc.toJS() as unknown)
  if (rawDocs.length === 0 || !rawDocs.every(isObject))
    return [`${filePath}: does not parse as valid pnpm lockfile YAML mappings`]

  const newDocs = rawDocs
  if (!newDocs.some(doc => typeof doc.lockfileVersion === 'string' || typeof doc.lockfileVersion === 'number'))
    return [`${filePath}: missing lockfileVersion`]
  const oldDocs = before === null ? [] : parseLockfileDocs(before)
  const problems: string[] = []

  // Collect baseline workspace importers so new `workspace:` links can only target existing workspace packages
  // and lockfile replacements cannot silently drop workspace importers.
  const baselineImporters = new Set<string>()
  for (const doc of oldDocs) {
    if (isObject(doc.importers)) {
      for (const importer of Object.keys(doc.importers))
        baselineImporters.add(importer)
    }
  }
  if (baselineImporters.size > 0) {
    const nextImporters = new Set<string>()
    for (const doc of newDocs) {
      if (doc.importers !== undefined && !isObject(doc.importers)) {
        problems.push(`${filePath}: importers is not a mapping`)
        continue
      }
      if (isObject(doc.importers)) {
        for (const [importer, fields] of Object.entries(doc.importers)) {
          if (!isObject(fields)) {
            problems.push(`${filePath}: importer ${show(importer)} is not a mapping`)
            continue
          }
          for (const depField of DEPENDENCY_FIELDS) {
            if (fields[depField] !== undefined && !isObject(fields[depField]))
              problems.push(`${filePath}: importer ${show(importer)} ${depField} is not a mapping`)
          }
          nextImporters.add(importer)
        }
      }
    }
    for (const importer of baselineImporters) {
      if (!nextImporters.has(importer))
        problems.push(`${filePath}: removes baseline importer ${show(importer)}`)
    }
  }

  // Collect package and snapshot keys across the patched lockfile to verify no registry dependency
  // has been orphaned by deleting or truncating `packages` / `snapshots`.
  const newPackageKeys = new Set<string>()
  const newSnapshotKeys = new Set<string>()
  let usesSnapshotsSection = false
  for (const doc of newDocs) {
    if (isObject(doc.packages)) {
      for (const key of Object.keys(doc.packages))
        newPackageKeys.add(key)
    }
    if (isObject(doc.snapshots)) {
      usesSnapshotsSection = true
      for (const key of Object.keys(doc.snapshots))
        newSnapshotKeys.add(key)
    }
    if (typeof doc.lockfileVersion === 'string' && /^9(?:\.|$)/.test(doc.lockfileVersion))
      usesSnapshotsSection = true
    if (typeof doc.lockfileVersion === 'number' && Math.floor(doc.lockfileVersion) === 9)
      usesSnapshotsSection = true
  }

  // 1. Validate importer entries first and collect verified `workspace:` link versions.
  const validatedWorkspaceLinkVersions = new Set<string>()
  const oldImporters = new Map<string, [string | null, Json]>()
  for (const [id, key, entry, doc] of lockfileImporterEntries(oldDocs)) {
    const specifier = isObject(entry) ? entry.specifier : undefined
    oldImporters.set(id, [expectedLockfilePackage(doc, key, specifier), entry])
  }
  for (const [id, key, entry, doc] of lockfileImporterEntries(newDocs)) {
    const [, importer, field] = JSON.parse(id) as [number, string, string]
    const where = `${filePath}: ${importer} ${field}.${key}`
    if (!isObject(entry)) {
      problems.push(`${where} is not a valid dependency entry`)
      continue
    }
    // Every retained registry dependency must resolve to an entry in `packages` (and `snapshots` for v9).
    if (typeof entry.version === 'string') {
      const refKeys = lockfileSnapshotAndPackageKeys(key, entry.version)
      if (refKeys !== null) {
        if (!lockfileHasKey(newPackageKeys, refKeys.packageKey))
          problems.push(`${where} references missing package entry ${show(refKeys.packageKey)}`)
        if (usesSnapshotsSection && !lockfileHasKey(newSnapshotKeys, refKeys.snapshotKey))
          problems.push(`${where} references missing snapshot entry ${show(refKeys.snapshotKey)}`)
      }
    }
    const old = oldImporters.get(id)
    if (old && deepEqual(old[1], entry))
      continue
    if (
      typeof entry.specifier === 'string'
      && /^workspace:[\w.*^~<>=-]+$/i.test(entry.specifier)
      && typeof entry.version === 'string'
    ) {
      const targetImporter = resolveWorkspaceLinkTarget(importer, entry.version)
      const expected = expectedLockfilePackage(doc, key, entry.specifier)
      const baselinePkg = old ? old[0] : key.toLowerCase()
      const targetPkgName = targetImporter !== null
        ? options.workspacePackageNames?.get(targetImporter)?.toLowerCase()
        : undefined
      if (
        targetImporter !== null
        && baselineImporters.has(targetImporter)
        && expected !== null
        && expected === baselinePkg
        && targetPkgName !== undefined
        && targetPkgName === expected
      ) {
        validatedWorkspaceLinkVersions.add(entry.version)
        continue
      }
    }
    const expected = expectedLockfilePackage(doc, key, entry.specifier)
    const resolved = resolvedLockfilePackage(key, entry.version)
    if (expected === null || resolved === null) {
      problems.push(`${where} resolves ${show(entry.version)}, which is not a registry version`)
    }
    else if (resolved !== expected || expected !== (old ? old[0] : key.toLowerCase())) {
      problems.push(`${where} resolves ${show(entry.version)}, swapping package from ${show(old ? old[0] : key.toLowerCase())}`)
    }
  }

  // 2. Check added non-registry lines (skipping unchanged lines, `deprecated:` blocks, and validated workspace links).
  const oldLines = new Set((before ?? '').split('\n').map(line => line.trim()))
  let freeTextIndent = -1
  for (const line of after.split('\n')) {
    const trimmed = line.trim()
    if (freeTextIndent >= 0 && (trimmed === '' || indentOf(line) > freeTextIndent))
      continue
    freeTextIndent = -1
    const freeText = DEPRECATED_KEY.exec(line)
    if (freeText) {
      freeTextIndent = freeText[1]!.length
      continue
    }
    if (oldLines.has(trimmed))
      continue
    const versionLine = /^version:[ \t]*['"]?([^'"\s]+)['"]?$/.exec(trimmed)
    if (versionLine && validatedWorkspaceLinkVersions.has(versionLine[1]!.trim()))
      continue
    if (NON_REGISTRY_LOCK_LINE.test(trimmed))
      problems.push(`${filePath}: adds non-registry lockfile line ${show(trimmed)}`)
  }

  // 3. Block modifications to lockfile `patchedDependencies`.
  for (let index = 0; index < Math.max(oldDocs.length, newDocs.length); index++) {
    const oldPatched = oldDocs[index]?.patchedDependencies
    const newPatched = newDocs[index]?.patchedDependencies
    if (!deepEqual(oldPatched, newPatched))
      problems.push(`${filePath}: modifies \`patchedDependencies\``)
  }

  // 4. Check transitive dependency aliases:
  //    - Existing snapshots/packages compare strictly against their own exact baseline entry key,
  //      blocking both adding a new alias and dropping an existing alias to a different package.
  //    - Brand-new snapshot versions preserve an unambiguous baseline parent alias and otherwise
  //      require dependencies to resolve to their own package name.
  const oldExactSnapshots = new Set<string>()
  const oldExactEdgeVersions = new Set<string>()
  const oldExactEdgeTargetMap = new Map<string, string>()
  const oldParentEdgeTargets = new Map<string, Set<string>>()
  for (const doc of oldDocs) {
    for (const section of ['packages', 'snapshots'] as const) {
      const entries = doc[section]
      if (!isObject(entries))
        continue
      for (const key of Object.keys(entries))
        oldExactSnapshots.add(JSON.stringify([section, key]))
    }
  }
  for (const edge of lockfilePackageDependencies(oldDocs)) {
    if (edge.name === null || edge.entryKey === null || edge.parentPkg === null || edge.field === null)
      continue
    oldExactEdgeVersions.add(JSON.stringify([edge.section, edge.entryKey, edge.field, edge.name, edge.version]))
    const target = resolvedLockfilePackage(edge.name, edge.version)
    if (target !== null) {
      oldExactEdgeTargetMap.set(JSON.stringify([edge.section, edge.entryKey, edge.field, edge.name]), target)
      const parentEdgeKey = JSON.stringify([edge.section, edge.parentPkg, edge.field, edge.name])
      let targets = oldParentEdgeTargets.get(parentEdgeKey)
      if (!targets) {
        targets = new Set<string>()
        oldParentEdgeTargets.set(parentEdgeKey, targets)
      }
      targets.add(target)
    }
  }
  for (const edge of lockfilePackageDependencies(newDocs)) {
    if (edge.name === null || edge.entryKey === null || edge.parentPkg === null || edge.field === null) {
      problems.push(`${filePath}: ${edge.where} is not a mapping`)
      continue
    }
    if (edge.field === 'dependencies' && typeof edge.version === 'string') {
      const refKeys = lockfileSnapshotAndPackageKeys(edge.name, edge.version)
      if (refKeys !== null) {
        if (!lockfileHasKey(newPackageKeys, refKeys.packageKey))
          problems.push(`${filePath}: ${edge.where} references missing package entry ${show(refKeys.packageKey)}`)
        if (usesSnapshotsSection && !lockfileHasKey(newSnapshotKeys, refKeys.snapshotKey))
          problems.push(`${filePath}: ${edge.where} references missing snapshot entry ${show(refKeys.snapshotKey)}`)
      }
    }
    if (oldExactEdgeVersions.has(JSON.stringify([edge.section, edge.entryKey, edge.field, edge.name, edge.version])))
      continue
    const target = resolvedLockfilePackage(edge.name, edge.version)
    if (target === null) {
      problems.push(`${filePath}: ${edge.where} resolves ${show(edge.version)}, which is not a registry version`)
      continue
    }
    const snapshotExisted = oldExactSnapshots.has(JSON.stringify([edge.section, edge.entryKey]))
    if (snapshotExisted) {
      const priorTarget = oldExactEdgeTargetMap.get(JSON.stringify([edge.section, edge.entryKey, edge.field, edge.name]))
      const expectedTarget = priorTarget ?? edge.name.toLowerCase()
      if (target !== expectedTarget)
        problems.push(`${filePath}: ${edge.where} resolves ${show(edge.version)}, swapping package from ${expectedTarget}`)
    }
    else {
      const baselineTargets = oldParentEdgeTargets.get(JSON.stringify([edge.section, edge.parentPkg, edge.field, edge.name]))
      const expectedTarget = baselineTargets && baselineTargets.size === 1
        ? [...baselineTargets][0]!
        : edge.name.toLowerCase()
      if (target !== expectedTarget)
        problems.push(`${filePath}: ${edge.where} resolves ${show(edge.version)}, swapping package from ${expectedTarget}`)
    }
  }

  // 5. Check added/changed package resolutions use registry `integrity` only.
  for (let index = 0; index < newDocs.length; index++) {
    const entries = newDocs[index]!.packages
    if (entries === undefined || entries === null)
      continue
    if (!isObject(entries)) {
      problems.push(`${filePath}: packages is not a mapping`)
      continue
    }
    const rawOldPackages = oldDocs[index]?.packages
    const oldEntries: JsonObject = isObject(rawOldPackages) ? rawOldPackages : {}
    for (const [key, entry] of Object.entries(entries)) {
      const resolution = isObject(entry) ? entry.resolution : entry
      const oldEntry = oldEntries[key]
      if (isObject(oldEntry) && deepEqual(oldEntry.resolution, resolution))
        continue
      const keys = isObject(resolution) ? Object.keys(resolution) : []
      if (!isObject(resolution) || keys.length !== 1 || keys[0] !== 'integrity' || typeof resolution.integrity !== 'string') {
        problems.push(`${filePath}: packages.${key} resolves ${show(resolution ?? null)}, not a registry integrity`)
      }
    }
  }

  return problems
}

function npmLockNodeModulesPackage(pkgKey: string): string | null {
  const marker = 'node_modules/'
  const idx = pkgKey.lastIndexOf(marker)
  if (idx === -1)
    return null
  const pkg = pkgKey.slice(idx + marker.length)
  return pkg.length > 0 ? pkg.toLowerCase() : null
}

function collectNpmLockAllowedOrigins(doc: JsonObject): Set<string> {
  const origins = new Set<string>(['https://registry.npmjs.org'])
  const addUrl = (value: unknown) => {
    if (typeof value !== 'string')
      return
    try {
      const parsed = new URL(value)
      if (parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '')
        origins.add(parsed.origin.toLowerCase())
    }
    catch {
      // Ignore non-URL values.
    }
  }
  if (isObject(doc.packages)) {
    for (const entry of Object.values(doc.packages)) {
      if (isObject(entry))
        addUrl(entry.resolved)
    }
  }
  const walkDeps = (deps: unknown) => {
    if (!isObject(deps))
      return
    for (const entry of Object.values(deps)) {
      if (!isObject(entry))
        continue
      addUrl(entry.resolved)
      walkDeps(entry.dependencies)
    }
  }
  walkDeps(doc.dependencies)
  return origins
}

function isAllowedNpmRegistryResolvedUrl(
  resolved: unknown,
  allowedOrigins: ReadonlySet<string>,
  expectedPackage: string,
): boolean {
  if (typeof resolved !== 'string')
    return false
  let parsed: URL
  try {
    parsed = new URL(resolved)
  }
  catch {
    return false
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || !allowedOrigins.has(parsed.origin.toLowerCase())
  ) {
    return false
  }
  const dashIdx = parsed.pathname.indexOf('/-/')
  if (dashIdx === -1 || !parsed.pathname.endsWith('.tgz'))
    return false
  let decodedPrefix: string
  try {
    decodedPrefix = decodeURIComponent(parsed.pathname.slice(0, dashIdx)).toLowerCase()
  }
  catch {
    return false
  }
  if (decodedPrefix === `/${expectedPackage}`)
    return true
  if (parsed.origin.toLowerCase() === 'https://registry.npmjs.org')
    return false
  if (!decodedPrefix.endsWith(`/${expectedPackage}`))
    return false
  if (!expectedPackage.startsWith('@')) {
    const preceding = decodedPrefix.slice(0, -(expectedPackage.length + 1))
    const prevSegment = preceding.slice(preceding.lastIndexOf('/') + 1)
    if (prevSegment.startsWith('@'))
      return false
  }
  return true
}

export function checkNpmLockfileChange(
  filePath: string,
  before: string | null,
  after: string | null,
): string[] {
  if (after === null) {
    if (before === null)
      return []
    return [`${filePath}: deleting ${basename(filePath)} is blocked`]
  }
  const old = before === null ? {} : parseJson(before)
  const next = parseJson(after)
  if (!isObject(old) || !isObject(next))
    return [`${filePath}: is not a valid JSON object`]
  if (typeof next.lockfileVersion !== 'number' || ![1, 2, 3].includes(next.lockfileVersion))
    return [`${filePath}: missing valid lockfileVersion`]

  const allowedOrigins = collectNpmLockAllowedOrigins(old)
  const problems: string[] = []

  // Validate lockfile v2/v3 `packages` entries.
  const oldPackages = isObject(old.packages) ? old.packages : {}
  if (next.packages !== undefined) {
    if (!isObject(next.packages)) {
      problems.push(`${filePath}: packages is not an object`)
    }
    else {
      for (const [pkgKey, entry] of Object.entries(next.packages)) {
        const oldEntry = oldPackages[pkgKey]
        if (Object.hasOwn(oldPackages, pkgKey) && deepEqual(oldEntry, entry))
          continue
        if (!isObject(entry)) {
          problems.push(`${filePath}: packages.${pkgKey} is not an object`)
          continue
        }
        if (entry.link === true)
          problems.push(`${filePath}: packages.${pkgKey} adds untrusted link entry`)
        const keyPkg = npmLockNodeModulesPackage(pkgKey)
        if (keyPkg !== null) {
          const oldAlias = isObject(oldEntry) && typeof oldEntry.name === 'string' ? oldEntry.name.toLowerCase() : keyPkg
          const nextAlias = typeof entry.name === 'string' ? entry.name.toLowerCase() : keyPkg
          if (nextAlias !== oldAlias)
            problems.push(`${filePath}: packages.${pkgKey} swaps package from ${show(oldAlias)} to ${show(nextAlias)}`)
          if (entry.resolved !== undefined) {
            if (!isAllowedNpmRegistryResolvedUrl(entry.resolved, allowedOrigins, oldAlias))
              problems.push(`${filePath}: packages.${pkgKey} resolves untrusted URL ${show(entry.resolved)}`)
            if (typeof entry.integrity !== 'string' || entry.integrity.trim().length === 0)
              problems.push(`${filePath}: packages.${pkgKey} is missing registry integrity`)
          }
          else if (entry.inBundle !== true && entry.extraneous !== true) {
            problems.push(`${filePath}: packages.${pkgKey} is missing registry resolved URL`)
          }
        }
        else {
          // Root or workspace importer entry in `packages`.
          const oldObj = isObject(oldEntry) ? oldEntry : {}
          for (const field of DEPENDENCY_FIELDS) {
            if (!deepEqual(oldObj[field], entry[field]))
              problems.push(...checkSpecifierMap(`${filePath}: packages.${pkgKey || '(root)'}.${field}`, oldObj[field], entry[field]))
          }
        }
      }
    }
  }

  // Validate lockfile v1/v2 `dependencies` tree.
  const checkDepTree = (where: string, oldDeps: unknown, nextDeps: unknown) => {
    if (nextDeps === undefined)
      return
    if (!isObject(nextDeps)) {
      problems.push(`${where} is not an object`)
      return
    }
    const oldMap = isObject(oldDeps) ? oldDeps : {}
    for (const [name, entry] of Object.entries(nextDeps)) {
      const oldEntry = oldMap[name]
      if (Object.hasOwn(oldMap, name) && deepEqual(oldEntry, entry))
        continue
      if (!isObject(entry)) {
        problems.push(`${where}.${name} is not an object`)
        continue
      }
      if (typeof entry.version === 'string' && !isSafeRegistrySpecifier(entry.version))
        problems.push(`${where}.${name} has untrusted non-registry version ${show(entry.version)}`)
      if (entry.resolved !== undefined) {
        const expectedPkg = isObject(oldEntry) ? installedPackage(name, oldEntry.version) : name.toLowerCase()
        if (!isAllowedNpmRegistryResolvedUrl(entry.resolved, allowedOrigins, expectedPkg))
          problems.push(`${where}.${name} resolves untrusted URL ${show(entry.resolved)}`)
        if (typeof entry.integrity !== 'string' || entry.integrity.trim().length === 0)
          problems.push(`${where}.${name} is missing registry integrity`)
      }
      if (entry.dependencies !== undefined)
        checkDepTree(`${where}.${name}.dependencies`, isObject(oldEntry) ? oldEntry.dependencies : undefined, entry.dependencies)
    }
  }
  if (next.dependencies !== undefined)
    checkDepTree(`${filePath}: dependencies`, old.dependencies, next.dependencies)

  return problems
}

/**
 * Validates semantic changes to `package.json`, `package.{yaml,yml,json5}`, `package-lock.json`,
 * `npm-shrinkwrap.json`, `pnpm-workspace.yaml`, or `pnpm-lock.yaml` by comparing base (`before`)
 * vs patched (`after`) file contents.
 */
export function checkManifestChange(
  filePath: string,
  before: string | null,
  after: string | null,
  options: ManifestGuardOptions = {},
): string[] {
  switch (basename(filePath)) {
    case 'package.json':
      return checkPackageJsonChange(filePath, before, after, options)
    case 'package-lock.json':
    case 'npm-shrinkwrap.json':
      return checkNpmLockfileChange(filePath, before, after)
    case 'package.yaml':
    case 'package.yml': {
      if (after === null) {
        if (before === null)
          return []
        const old = parseYamlSafe(before)
        if (!isObject(old))
          return [`${filePath}: deleting unparseable manifest is blocked`]
        return checkManifestObjectChange(filePath, old, {}, options)
      }
      const yamlProblems = checkHazardousYaml(filePath, after)
      if (yamlProblems.length > 0)
        return yamlProblems
      const docs = parseAllDocuments(after)
      if (docs.length > 1)
        return [`${filePath}: contains multiple YAML documents`]
      const next = docs.length === 0 ? {} : (docs[0]!.toJS() ?? {})
      const old = before === null ? {} : parseYamlSafe(before)
      if (!isObject(old) || !isObject(next))
        return [`${filePath}: is not a YAML mapping`]
      return checkManifestObjectChange(filePath, old, next, options)
    }
    case 'package.json5':
      return after === null && before === null ? [] : [`${filePath}: pnpm JSON5 manifest modifications are blocked`]
    case 'pnpm-workspace.yaml':
      return checkWorkspaceYamlChange(filePath, before, after)
    case 'pnpm-lock.yaml':
      return checkLockfileChange(filePath, before, after, options)
    default:
      return []
  }
}
