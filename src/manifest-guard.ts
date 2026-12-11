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

export interface NpmNestedOverrideRule {
  parent: string
  parentRange: string | null
  child: string
  childRange: string | null
  target: string
}

export interface ManifestDependencySpecs {
  dependencies?: ReadonlyMap<string, string>
  devDependencies?: ReadonlyMap<string, string>
  optionalDependencies?: ReadonlyMap<string, string>
  peerDependencies?: ReadonlyMap<string, string>
  optionalPeerDependencies?: ReadonlySet<string>
  overriddenDeps?: ReadonlySet<string>
  npmOverrides?: ReadonlyMap<string, string>
  npmNestedOverrides?: readonly NpmNestedOverrideRule[]
  pnpmOverrides?: ReadonlyMap<string, string>
}

export interface WorkspaceLockfileConfig {
  autoInstallPeers?: boolean
  overrides?: ReadonlyMap<string, string>
  catalog?: ReadonlyMap<string, string>
  catalogs?: ReadonlyMap<string, ReadonlyMap<string, string>>
}

export interface ManifestGuardOptions {
  /** When true, permits added or modified `scripts` entries in `package.json`. Defaults to false. */
  allowScriptsChange?: boolean
  /**
   * Patched `package.json` dependency specifiers keyed by lockfile importer path
   * (`"."` for root, `"packages/foo"` for workspace importers). When provided,
   * lockfile guards verify every retained manifest dependency specifier and resolved
   * version matches the patched lockfile graph.
   */
  importerManifestDeps?: ReadonlyMap<string, ManifestDependencySpecs>
  /**
   * Patched `pnpm-workspace.yaml` `overrides`, `catalog`, and `catalogs` configuration.
   * When provided, `pnpm-lock.yaml` validation verifies staged overrides and catalogs match
   * the lockfile.
   */
  workspaceConfig?: WorkspaceLockfileConfig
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
  'allowScripts',
  'trustedDependencies',
  'dependenciesMeta',
  'devEngines',
  'lavamoat',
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
  if (/^catalog:[\w.-]*$/i.test(trimmed))
    return true
  if (trimmed.startsWith('workspace:')) {
    const wsRange = trimmed.slice('workspace:'.length)
    if (wsRange === '*' || wsRange === '^' || wsRange === '~')
      return true
    if (wsRange.length === 0 || wsRange.startsWith('.') || /[\\/:]/.test(wsRange))
      return false
    return parseSemverIntervals(wsRange) !== null
  }
  let rangeText = trimmed
  const aliasMatch = /^npm:(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*@(.*)$/i.exec(rangeText)
  if (aliasMatch) {
    rangeText = aliasMatch[1]!.trim()
    if (rangeText.length === 0)
      return false
  }
  if (rangeText.startsWith('.') || /[\\/:]/.test(rangeText))
    return false
  if (rangeText === '*')
    return true
  if (isDistTagSpecifier(rangeText))
    return true
  return REGISTRY_SPECIFIER.test(trimmed) && parseSemverIntervals(rangeText) !== null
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

  if (!deepEqual(oldObj.packageManager, nextObj.packageManager)) {
    if (nextObj.packageManager === undefined) {
      problems.push(`${filePath}: removes \`packageManager\` pin`)
    }
    else {
      const oldMgr = typeof oldObj.packageManager === 'string' ? PACKAGE_MANAGER_SPEC.exec(oldObj.packageManager)?.[1] : undefined
      const nextMgr = typeof nextObj.packageManager === 'string' ? PACKAGE_MANAGER_SPEC.exec(nextObj.packageManager)?.[1] : undefined
      if (!nextMgr || (oldMgr !== undefined && nextMgr !== oldMgr))
        problems.push(`${filePath}: packageManager ${show(nextObj.packageManager)} is not a valid package manager version`)
    }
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
    const importers: Array<[string, JsonObject]> = []
    if (isObject(doc.importers)) {
      for (const [importer, fields] of Object.entries(doc.importers)) {
        if (isObject(fields))
          importers.push([importer, fields])
      }
    }
    else if (DEPENDENCY_FIELDS.some(field => isObject(doc[field]))) {
      importers.push(['.', doc])
    }
    for (const [importer, fields] of importers) {
      for (const [field, deps] of Object.entries(fields)) {
        if (!isObject(deps) || !(DEPENDENCY_FIELDS as readonly string[]).includes(field))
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

interface Semver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface SemverComparator {
  op: '=' | '>' | '>=' | '<' | '<='
  ver: Semver
  hasPrerelease: boolean
}

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i
const PARTIAL_SEMVER_RE = /^v?(\d+|x|\*)(?:\.(\d+|x|\*)(?:\.(\d+|x|\*)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?)?)?$/i
const DIST_TAG_SPEC_RE = /^[a-z][\w.-]*$/i

function parseSemver(raw: string): Semver | null {
  const m = SEMVER_CORE_RE.exec(raw.trim())
  if (!m)
    return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

function compareSemverIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a)
  const bNum = /^\d+$/.test(b)
  if (aNum && bNum)
    return Number(a) - Number(b)
  if (aNum)
    return -1
  if (bNum)
    return 1
  return a < b ? -1 : a > b ? 1 : 0
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major)
    return a.major - b.major
  if (a.minor !== b.minor)
    return a.minor - b.minor
  if (a.patch !== b.patch)
    return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0)
    return 0
  if (a.prerelease.length === 0)
    return 1
  if (b.prerelease.length === 0)
    return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined)
      return -1
    if (bi === undefined)
      return 1
    const cmp = compareSemverIdentifiers(ai, bi)
    if (cmp !== 0)
      return cmp
  }
  return 0
}

function parsePartialVersion(raw: string): {
  major: number | null
  minor: number | null
  patch: number | null
  prerelease: string[]
} | null {
  const m = PARTIAL_SEMVER_RE.exec(raw.trim())
  if (!m)
    return null
  const parsePart = (value: string | undefined): number | null => {
    if (value === undefined || value === '*' || value === 'x' || value === 'X')
      return null
    return Number(value)
  }
  return {
    major: parsePart(m[1]),
    minor: parsePart(m[2]),
    patch: parsePart(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

function makeCmp(op: SemverComparator['op'], major: number, minor: number, patch: number, prerelease: string[] = []): SemverComparator {
  return {
    op,
    ver: { major, minor, patch, prerelease },
    hasPrerelease: prerelease.length > 0,
  }
}

function expandSemverToken(token: string): SemverComparator[] | null {
  const trimmed = token.trim()
  if (trimmed === '' || trimmed === '*' || trimmed === 'x' || trimmed === 'X')
    return [makeCmp('>=', 0, 0, 0)]

  const opMatch = /^(>=|<=|[><=^~])(.*)$/.exec(trimmed)
  const op = opMatch ? opMatch[1]! : ''
  const rest = opMatch ? opMatch[2]!.trim() : trimmed
  const p = parsePartialVersion(rest)
  if (!p)
    return null
  if (p.major === null)
    return op === '' || op === '=' || op === '>=' || op === '<=' ? [makeCmp('>=', 0, 0, 0)] : null

  const M = p.major
  const m = p.minor
  const patch = p.patch
  const pre = p.prerelease

  if (op === '^') {
    if (m === null)
      return [makeCmp('>=', M, 0, 0), makeCmp('<', M + 1, 0, 0, ['0'])]
    if (patch === null) {
      return M === 0
        ? [makeCmp('>=', 0, m, 0), makeCmp('<', 0, m + 1, 0, ['0'])]
        : [makeCmp('>=', M, m, 0), makeCmp('<', M + 1, 0, 0, ['0'])]
    }
    const lower = makeCmp('>=', M, m, patch, pre)
    if (M > 0)
      return [lower, makeCmp('<', M + 1, 0, 0, ['0'])]
    if (m > 0)
      return [lower, makeCmp('<', 0, m + 1, 0, ['0'])]
    return [lower, makeCmp('<', 0, 0, patch + 1, ['0'])]
  }

  if (op === '~') {
    if (m === null)
      return [makeCmp('>=', M, 0, 0), makeCmp('<', M + 1, 0, 0, ['0'])]
    if (patch === null)
      return [makeCmp('>=', M, m, 0), makeCmp('<', M, m + 1, 0, ['0'])]
    return [makeCmp('>=', M, m, patch, pre), makeCmp('<', M, m + 1, 0, ['0'])]
  }

  if (op === '' || op === '=') {
    if (m === null)
      return [makeCmp('>=', M, 0, 0), makeCmp('<', M + 1, 0, 0, ['0'])]
    if (patch === null)
      return [makeCmp('>=', M, m, 0), makeCmp('<', M, m + 1, 0, ['0'])]
    return [makeCmp('=', M, m, patch, pre)]
  }

  if (op === '>=')
    return [makeCmp('>=', M, m ?? 0, patch ?? 0, pre)]
  if (op === '<=') {
    if (m === null)
      return [makeCmp('<', M + 1, 0, 0, ['0'])]
    if (patch === null)
      return [makeCmp('<', M, m + 1, 0, ['0'])]
    return [makeCmp('<=', M, m, patch, pre)]
  }
  if (op === '>') {
    if (m === null)
      return [makeCmp('>=', M + 1, 0, 0)]
    if (patch === null)
      return [makeCmp('>=', M, m + 1, 0)]
    return [makeCmp('>', M, m, patch, pre)]
  }
  if (op === '<') {
    if (m === null)
      return [makeCmp('<', M, 0, 0, ['0'])]
    if (patch === null)
      return [makeCmp('<', M, m, 0, ['0'])]
    return [makeCmp('<', M, m, patch, pre)]
  }
  return null
}

function testSemverComparator(version: Semver, cmp: SemverComparator): boolean {
  const diff = compareSemver(version, cmp.ver)
  switch (cmp.op) {
    case '=':
      return diff === 0
    case '>':
      return diff > 0
    case '>=':
      return diff >= 0
    case '<':
      return diff < 0
    case '<=':
      return diff <= 0
  }
}

function parseComparatorSet(branch: string): SemverComparator[] | null {
  const trimmed = branch.trim()
  if (trimmed === '' || trimmed === '*' || trimmed === 'x' || trimmed === 'X')
    return [makeCmp('>=', 0, 0, 0)]
  const hyphenIdx = trimmed.indexOf(' - ')
  if (hyphenIdx !== -1) {
    const left = trimmed.slice(0, hyphenIdx).trim()
    const right = trimmed.slice(hyphenIdx + 3).trim()
    const lower = expandSemverToken(`>=${left}`)
    const upper = expandSemverToken(`<=${right}`)
    return lower && upper ? [...lower, ...upper] : null
  }
  const rawTokens = trimmed.split(/\s+/).filter(Boolean)
  const mergedTokens: string[] = []
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!
    if (/^(?:>=|<=|[><=^~])$/.test(tok) && i + 1 < rawTokens.length) {
      mergedTokens.push(`${tok}${rawTokens[i + 1]!}`)
      i++
    }
    else {
      mergedTokens.push(tok)
    }
  }
  const result: SemverComparator[] = []
  for (const tok of mergedTokens) {
    const expanded = expandSemverToken(tok)
    if (!expanded)
      return null
    result.push(...expanded)
  }
  return result
}

function isDistTagSpecifier(spec: string): boolean {
  return DIST_TAG_SPEC_RE.test(spec) && !/^v\d/i.test(spec)
}

function satisfiesSemverSpecifier(resolvedVersion: string, rawSpecifier: string): boolean {
  const specTrimmed = rawSpecifier.trim()
  if (specTrimmed === '' || specTrimmed === '*' || isDistTagSpecifier(specTrimmed))
    return true
  if (specTrimmed.startsWith('catalog:'))
    return true
  let rangeText = specTrimmed
  if (rangeText.startsWith('workspace:')) {
    const wsRange = rangeText.slice('workspace:'.length)
    if (wsRange === '*' || wsRange === '^' || wsRange === '~' || wsRange === '')
      return true
    rangeText = wsRange
  }
  const aliasMatch = /^npm:(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*@(.*)$/i.exec(rangeText)
  if (aliasMatch) {
    rangeText = aliasMatch[1]!.trim()
    if (rangeText === '' || rangeText === '*' || isDistTagSpecifier(rangeText))
      return true
  }

  const parsedVersion = parseSemver(resolvedVersion)
  if (!parsedVersion)
    return false

  const branches = rangeText.split('||')
  let matched = false
  for (const branch of branches) {
    const comparators = parseComparatorSet(branch)
    if (!comparators)
      continue
    if (!comparators.every(cmp => testSemverComparator(parsedVersion, cmp)))
      continue
    if (parsedVersion.prerelease.length > 0) {
      const prereleaseAllowed = comparators.some(cmp =>
        cmp.hasPrerelease
        && cmp.ver.major === parsedVersion.major
        && cmp.ver.minor === parsedVersion.minor
        && cmp.ver.patch === parsedVersion.patch,
      )
      if (!prereleaseAllowed)
        continue
    }
    matched = true
    break
  }
  return matched
}

function extractConcreteLockfileVersion(rawVersion: string): string | null {
  const trimmed = rawVersion.trim()
  if (/^(?:link|file|portal|git|git\+[a-z]+|github|gitlab|bitbucket|https?):/i.test(trimmed))
    return null
  const parenIdx = trimmed.indexOf('(')
  const base = parenIdx === -1 ? trimmed : trimmed.slice(0, parenIdx)
  const aliasAt = base.lastIndexOf('@')
  const candidate = aliasAt > 0 ? base.slice(aliasAt + 1) : base
  return parseSemver(candidate) ? candidate : null
}

function resolveCatalogSpecifier(doc: JsonObject, specifier: string, key: string): string | null {
  if (!specifier.startsWith('catalog:'))
    return null
  const catalogs = isObject(doc.catalogs) ? doc.catalogs : {}
  const catalogName = specifier.slice('catalog:'.length) || 'default'
  const catalog = catalogs[catalogName]
  const entry = isObject(catalog) ? catalog[key] : undefined
  if (isObject(entry) && typeof entry.specifier === 'string')
    return entry.specifier
  return null
}

function resolveDollarOverrideRef(
  spec: string,
  rootSpecs: ManifestDependencySpecs | undefined,
): string | null {
  if (!spec.startsWith('$'))
    return spec
  const refName = spec.slice(1)
  if (!refName || !rootSpecs)
    return null
  return rootSpecs.dependencies?.get(refName)
    ?? rootSpecs.devDependencies?.get(refName)
    ?? rootSpecs.optionalDependencies?.get(refName)
    ?? null
}

interface SemverBound {
  ver: Semver
  inclusive: boolean
}

interface SemverInterval {
  lower: SemverBound | null
  upper: SemverBound | null
}

function comparatorSetToInterval(comparators: readonly SemverComparator[]): SemverInterval | null {
  let lower: SemverBound | null = null
  let upper: SemverBound | null = null
  const tightenLower = (ver: Semver, inclusive: boolean) => {
    if (!lower) {
      lower = { ver, inclusive }
      return
    }
    const cmp = compareSemver(ver, lower.ver)
    if (cmp > 0 || (cmp === 0 && !inclusive))
      lower = { ver, inclusive }
  }
  const tightenUpper = (ver: Semver, inclusive: boolean) => {
    if (!upper) {
      upper = { ver, inclusive }
      return
    }
    const cmp = compareSemver(ver, upper.ver)
    if (cmp < 0 || (cmp === 0 && !inclusive))
      upper = { ver, inclusive }
  }
  for (const c of comparators) {
    switch (c.op) {
      case '=':
        tightenLower(c.ver, true)
        tightenUpper(c.ver, true)
        break
      case '>=':
        tightenLower(c.ver, true)
        break
      case '>':
        tightenLower(c.ver, false)
        break
      case '<=':
        tightenUpper(c.ver, true)
        break
      case '<':
        tightenUpper(c.ver, false)
        break
    }
  }
  if (lower !== null && upper !== null) {
    const l = lower as SemverBound
    const u = upper as SemverBound
    const cmp = compareSemver(l.ver, u.ver)
    if (cmp > 0 || (cmp === 0 && (!l.inclusive || !u.inclusive)))
      return null
  }
  return { lower, upper }
}

function parseSemverIntervals(rawSpecifier: string): SemverInterval[] | null {
  let rangeText = rawSpecifier.trim()
  if (rangeText === '' || rangeText === '*' || isDistTagSpecifier(rangeText))
    return [{ lower: null, upper: null }]
  if (rangeText.startsWith('workspace:')) {
    const wsRange = rangeText.slice('workspace:'.length)
    if (wsRange === '*' || wsRange === '^' || wsRange === '~' || wsRange === '')
      return [{ lower: null, upper: null }]
    rangeText = wsRange
  }
  const aliasMatch = /^npm:(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*@(.*)$/i.exec(rangeText)
  if (aliasMatch) {
    rangeText = aliasMatch[1]!.trim()
    if (rangeText === '' || rangeText === '*' || isDistTagSpecifier(rangeText))
      return [{ lower: null, upper: null }]
  }
  const intervals: SemverInterval[] = []
  for (const branch of rangeText.split('||')) {
    const comps = parseComparatorSet(branch)
    if (!comps)
      return null
    const iv = comparatorSetToInterval(comps)
    if (iv)
      intervals.push(iv)
  }
  return intervals
}

function intervalsIntersect(a: SemverInterval, b: SemverInterval): boolean {
  let lower: SemverBound | null = a.lower
  if (b.lower) {
    if (!lower) {
      lower = b.lower
    }
    else {
      const cmp = compareSemver(b.lower.ver, lower.ver)
      if (cmp > 0 || (cmp === 0 && !b.lower.inclusive))
        lower = b.lower
    }
  }
  let upper: SemverBound | null = a.upper
  if (b.upper) {
    if (!upper) {
      upper = b.upper
    }
    else {
      const cmp = compareSemver(b.upper.ver, upper.ver)
      if (cmp < 0 || (cmp === 0 && !b.upper.inclusive))
        upper = b.upper
    }
  }
  if (!lower || !upper)
    return true
  const cmp = compareSemver(lower.ver, upper.ver)
  return cmp < 0 || (cmp === 0 && lower.inclusive && upper.inclusive)
}

function semverRangesIntersect(rangeA: string, rangeB: string): boolean {
  if (rangeA.trim() === rangeB.trim())
    return true
  const intervalsA = parseSemverIntervals(rangeA)
  const intervalsB = parseSemverIntervals(rangeB)
  if (!intervalsA || !intervalsB)
    return false
  for (const a of intervalsA) {
    for (const b of intervalsB) {
      if (intervalsIntersect(a, b))
        return true
    }
  }
  return false
}

function resolveApplicableTopLevelOverrides(
  overrides: unknown,
  depName: string,
  requestedSpec: string,
  rootSpecs?: ManifestDependencySpecs,
): string[] {
  if (!isObject(overrides))
    return []
  const target = depName.toLowerCase()
  const versionedMatches: string[] = []
  const unconditionalMatches: string[] = []
  for (const [selector, value] of Object.entries(overrides)) {
    if (selector.includes('>') || typeof value !== 'string' || value === '-')
      continue
    const { pkgName, selectorRange } = splitOverrideSelector(selector)
    if (pkgName !== target)
      continue
    if (selectorRange !== null && !semverRangesIntersect(selectorRange, requestedSpec))
      continue
    const resolved = resolveDollarOverrideRef(value, rootSpecs)
    if (resolved === null)
      continue
    if (selectorRange !== null)
      versionedMatches.push(resolved)
    else
      unconditionalMatches.push(resolved)
  }
  return versionedMatches.length > 0 ? versionedMatches : unconditionalMatches
}

function findMatchingTopLevelOverrideSpecs(
  overrides: unknown,
  depName: string,
  requestedSpec: string,
  rootSpecs: ManifestDependencySpecs | undefined,
): string[] {
  if (!isObject(overrides))
    return []
  const target = depName.toLowerCase()
  const matches: string[] = []
  for (const [selector, value] of Object.entries(overrides)) {
    if (selector.includes('>') || typeof value !== 'string' || value === '-')
      continue
    const { pkgName, selectorRange } = splitOverrideSelector(selector)
    if (pkgName !== target)
      continue
    if (selectorRange !== null && !semverRangesIntersect(selectorRange, requestedSpec))
      continue
    const resolved = resolveDollarOverrideRef(value, rootSpecs)
    if (resolved !== null)
      matches.push(resolved)
    if (value.startsWith('$'))
      matches.push(value)
  }
  return matches
}

function splitOverrideSelector(selector: string): { pkgName: string, selectorRange: string | null } {
  const at = selector.indexOf('@', 1)
  if (at === -1)
    return { pkgName: selector.toLowerCase(), selectorRange: null }
  return {
    pkgName: selector.slice(0, at).toLowerCase(),
    selectorRange: selector.slice(at + 1).trim() || null,
  }
}

/**
 * Returns true when `package.json` dependency or override fields changed between `before` and `after`.
 */
export function hasPackageDependencyChanges(before: string | null, after: string | null): boolean {
  const old = before === null ? {} : parseJson(before)
  const next = after === null ? {} : parseJson(after)
  if (!isObject(old) || !isObject(next))
    return true
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'overrides', 'resolutions'] as const) {
    if (!deepEqual(old[field], next[field]))
      return true
  }
  const oldPnpmOverrides = isObject(old.pnpm) ? old.pnpm.overrides : undefined
  const nextPnpmOverrides = isObject(next.pnpm) ? next.pnpm.overrides : undefined
  if (!deepEqual(oldPnpmOverrides, nextPnpmOverrides))
    return true
  return false
}

/**
 * Returns true when `pnpm-workspace.yaml` `packages`, `overrides`, `catalog`, or `catalogs` changed.
 */
export function hasWorkspaceConfigChanges(before: string | null, after: string | null): boolean {
  const old = before === null ? {} : parseYamlSafe(before)
  const next = after === null ? {} : parseYamlSafe(after)
  if (!isObject(old) || !isObject(next))
    return true
  for (const field of ['packages', 'overrides', 'catalog', 'catalogs'] as const) {
    if (!deepEqual(old[field], next[field]))
      return true
  }
  return false
}

function compileWorkspaceGlob(rawPattern: string): RegExp {
  let norm = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (norm === 'package.json')
    return /^\.$/
  if (norm.endsWith('/package.json'))
    norm = norm.slice(0, -'/package.json'.length)
  if (norm === '' || norm === '.')
    return /^\.$/
  let out = ''
  let i = 0
  while (i < norm.length) {
    if (norm.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 3
    }
    else if (norm.startsWith('/**', i) && i + 3 === norm.length) {
      out += '(?:/.*)?'
      i += 3
    }
    else if (norm.startsWith('**', i)) {
      out += '.*'
      i += 2
    }
    else if (norm[i] === '*') {
      out += '[^/]*'
      i += 1
    }
    else if (norm[i] === '?') {
      out += '[^/]'
      i += 1
    }
    else {
      out += norm[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  return new RegExp(`^${out}$`)
}

/**
 * Extracts workspace package glob patterns from `pnpm-workspace.yaml` (`packages: [...]`).
 */
export function extractPnpmWorkspacePatterns(workspaceYamlText: string): string[] | null {
  const parsed = parseYamlSafe(workspaceYamlText)
  if (!isObject(parsed) || !Array.isArray(parsed.packages))
    return null
  return parsed.packages.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
}

/**
 * Extracts workspace package glob patterns from root `package.json` (`workspaces: [...]` or `{ packages: [...] }`).
 */
export function extractNpmWorkspacePatterns(packageJsonText: string): string[] | null {
  const parsed = parseJson(packageJsonText)
  if (!isObject(parsed))
    return null
  const raw = Array.isArray(parsed.workspaces)
    ? parsed.workspaces
    : (isObject(parsed.workspaces) && Array.isArray(parsed.workspaces.packages) ? parsed.workspaces.packages : null)
  if (!raw)
    return null
  return raw.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
}

/**
 * Returns true when `importerKey` (workspace-relative directory path, e.g. `packages/app`)
 * is matched by the workspace `patterns` list (supporting `!` negation patterns).
 */
export function matchWorkspaceMember(importerKey: string, patterns: readonly string[]): boolean {
  const normalized = importerKey.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!normalized || normalized === '.')
    return true
  if (normalized.split('/').includes('node_modules'))
    return false
  let matched = false
  for (const raw of patterns) {
    const trimmed = raw.trim()
    if (!trimmed)
      continue
    const negated = trimmed.startsWith('!')
    const pat = negated ? trimmed.slice(1).trim() : trimmed
    if (!pat)
      continue
    if (compileWorkspaceGlob(pat).test(normalized))
      matched = !negated
  }
  return matched
}

/**
 * Discovers workspace importer keys under `lockDir` from staged repository tree paths (and any
 * tracked directory symlinks) that match the configured workspace package glob patterns.
 */
export function discoverWorkspaceImporters(
  lockDir: string,
  patterns: readonly string[],
  treePaths: readonly string[],
  symlinks: ReadonlyMap<string, string> = new Map(),
): string[] {
  const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const normLockDir = lockDir ? normalizePath(lockDir).replace(/\/+$/, '') : ''
  const normTree = treePaths.map(normalizePath)
  const manifestPaths = new Set<string>()
  for (const p of normTree) {
    if (p === 'package.json' || p.endsWith('/package.json'))
      manifestPaths.add(p)
  }
  if (symlinks.size > 0) {
    const treeSet = new Set(normTree)
    for (const rawLink of symlinks.keys()) {
      const linkPath = normalizePath(rawLink)
      const res = resolvePathThroughSymlinks(linkPath, symlinks)
      if (res.escaped || res.resolved === null)
        continue
      const resolvedPkg = res.resolved ? `${res.resolved}/package.json` : 'package.json'
      if (treeSet.has(resolvedPkg))
        manifestPaths.add(`${linkPath}/package.json`)
    }
  }
  const importers = new Set<string>()
  for (const p of manifestPaths) {
    let importer: string | null = null
    if (normLockDir === '') {
      importer = p === 'package.json' ? '.' : p.slice(0, -'/package.json'.length)
    }
    else if (p === `${normLockDir}/package.json`) {
      importer = '.'
    }
    else if (p.startsWith(`${normLockDir}/`)) {
      importer = p.slice(normLockDir.length + 1, -'/package.json'.length)
    }
    if (importer === null)
      continue
    if (importer === '.' || matchWorkspaceMember(importer, patterns))
      importers.add(importer)
  }
  return [...importers]
}

/**
 * Extracts `overrides`, `catalog`, and `catalogs` specifier maps from `pnpm-workspace.yaml`.
 */
export function extractWorkspaceLockfileConfig(workspaceYamlText: string): WorkspaceLockfileConfig | null {
  const parsed = parseYamlSafe(workspaceYamlText)
  if (!isObject(parsed))
    return null
  const result: {
    autoInstallPeers?: boolean
    overrides?: Map<string, string>
    catalog?: Map<string, string>
    catalogs?: Map<string, Map<string, string>>
  } = {}
  if (typeof parsed.autoInstallPeers === 'boolean')
    result.autoInstallPeers = parsed.autoInstallPeers
  if (isObject(parsed.overrides)) {
    const map = new Map<string, string>()
    for (const [k, v] of Object.entries(parsed.overrides)) {
      if (typeof v === 'string')
        map.set(k, v)
    }
    if (map.size > 0)
      result.overrides = map
  }
  if (isObject(parsed.catalog)) {
    const map = new Map<string, string>()
    for (const [k, v] of Object.entries(parsed.catalog)) {
      if (typeof v === 'string')
        map.set(k, v)
    }
    if (map.size > 0)
      result.catalog = map
  }
  if (isObject(parsed.catalogs)) {
    const cats = new Map<string, Map<string, string>>()
    for (const [catName, entries] of Object.entries(parsed.catalogs)) {
      if (!isObject(entries))
        continue
      const map = new Map<string, string>()
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === 'string')
          map.set(k, v)
      }
      if (map.size > 0)
        cats.set(catName, map)
    }
    if (cats.size > 0)
      result.catalogs = cats
  }
  return result
}

/**
 * Extracts declared `dependencies`, `devDependencies`, and `optionalDependencies` specifiers
 * (and top-level overridden package names / `pnpm.overrides`) from a `package.json` file for lockfile verification.
 */
export function extractManifestDependencySpecs(packageJsonText: string): ManifestDependencySpecs | null {
  const parsed = parseJson(packageJsonText)
  if (!isObject(parsed))
    return null
  const result: {
    dependencies?: Map<string, string>
    devDependencies?: Map<string, string>
    optionalDependencies?: Map<string, string>
    peerDependencies?: Map<string, string>
    optionalPeerDependencies?: Set<string>
    overriddenDeps?: Set<string>
    npmOverrides?: Map<string, string>
    npmNestedOverrides?: NpmNestedOverrideRule[]
    pnpmOverrides?: Map<string, string>
  } = {}
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    if (isObject(parsed[field])) {
      const map = new Map<string, string>()
      for (const [depName, spec] of Object.entries(parsed[field])) {
        if (typeof spec === 'string')
          map.set(depName, spec)
      }
      result[field] = map
    }
  }
  if (isObject(parsed.peerDependenciesMeta)) {
    const optionalPeers = new Set<string>()
    for (const [peerName, meta] of Object.entries(parsed.peerDependenciesMeta)) {
      if (isObject(meta) && meta.optional === true)
        optionalPeers.add(peerName)
    }
    if (optionalPeers.size > 0)
      result.optionalPeerDependencies = optionalPeers
  }
  const overridden = new Set<string>()
  const npmOv = new Map<string, string>()
  const npmNested: NpmNestedOverrideRule[] = []
  const collectOverrides = (raw: unknown, captureNpm: boolean) => {
    if (!isObject(raw))
      return
    for (const [selector, value] of Object.entries(raw)) {
      if (!selector.includes('>'))
        overridden.add(entryPackage(selector))
      if (!captureNpm)
        continue
      if (typeof value === 'string') {
        if (!selector.includes('>'))
          npmOv.set(selector, value)
      }
      else if (isObject(value)) {
        const parentInfo = splitOverrideSelector(selector)
        for (const [childSel, childVal] of Object.entries(value)) {
          if (typeof childVal !== 'string')
            continue
          if (childSel === '.') {
            npmOv.set(selector, childVal)
          }
          else {
            const childInfo = splitOverrideSelector(childSel)
            npmNested.push({
              parent: parentInfo.pkgName,
              parentRange: parentInfo.selectorRange,
              child: childInfo.pkgName,
              childRange: childInfo.selectorRange,
              target: childVal,
            })
          }
        }
      }
    }
  }
  collectOverrides(parsed.overrides, true)
  collectOverrides(parsed.resolutions, true)
  if (isObject(parsed.pnpm) && isObject(parsed.pnpm.overrides)) {
    collectOverrides(parsed.pnpm.overrides, false)
    const pnpmOv = new Map<string, string>()
    for (const [selector, spec] of Object.entries(parsed.pnpm.overrides)) {
      if (typeof spec === 'string')
        pnpmOv.set(selector, spec)
    }
    if (pnpmOv.size > 0)
      result.pnpmOverrides = pnpmOv
  }
  if (overridden.size > 0)
    result.overriddenDeps = overridden
  if (npmOv.size > 0)
    result.npmOverrides = npmOv
  if (npmNested.length > 0)
    result.npmNestedOverrides = npmNested
  return result
}

/**
 * Extracts importer directory keys present in an npm `package-lock.json` or `npm-shrinkwrap.json`
 * (`"."` for the root package, plus any workspace importer keys in `packages`).
 */
export function extractNpmLockfileBaselineImporters(lockfileContent: string | null): string[] {
  const importers = new Set<string>(['.'])
  if (lockfileContent === null)
    return [...importers]
  const parsed = parseJson(lockfileContent)
  if (isObject(parsed) && isObject(parsed.packages)) {
    for (const pkgKey of Object.keys(parsed.packages)) {
      if (pkgKey.length === 0)
        importers.add('.')
      else if (npmLockNodeModulesPackage(pkgKey) === null)
        importers.add(pkgKey)
    }
  }
  return [...importers]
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
    else if (DEPENDENCY_FIELDS.some(field => isObject(doc[field]))) {
      importers.add('.')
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
  if (rawDocs.length !== 1 || !isObject(rawDocs[0]))
    return [`${filePath}: must be a single valid pnpm lockfile YAML mapping`]

  const newDocs = [rawDocs[0]]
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
  const oldImporters = new Map<string, [string | null, Json, string, string, string]>()
  for (const [id, key, entry, doc] of lockfileImporterEntries(oldDocs)) {
    const [, importer, field] = JSON.parse(id) as [number, string, string]
    const specifier = isObject(entry) ? entry.specifier : undefined
    oldImporters.set(id, [expectedLockfilePackage(doc, key, specifier), entry, importer, field, key])
  }
  const newImporterDeps = new Map<string, Map<string, Map<string, { entry: Json, doc: JsonObject }>>>()
  for (const [id, key, entry, doc] of lockfileImporterEntries(newDocs)) {
    const [, importer, field] = JSON.parse(id) as [number, string, string]
    let byField = newImporterDeps.get(importer)
    if (!byField) {
      byField = new Map()
      newImporterDeps.set(importer, byField)
    }
    let deps = byField.get(field)
    if (!deps) {
      deps = new Map()
      byField.set(field, deps)
    }
    deps.set(key, { entry, doc })
    const where = `${filePath}: ${importer} ${field}.${key}`
    if (!isObject(entry)) {
      problems.push(`${where} is not a valid dependency entry`)
      continue
    }
    const old = oldImporters.get(id)
    const unchangedImporterEntry = old !== undefined && deepEqual(old[1], entry)
    // Every retained registry dependency must resolve to an entry in `packages` (and `snapshots` for v9).
    if (typeof entry.version === 'string') {
      const refKeys = lockfileSnapshotAndPackageKeys(key, entry.version)
      if (refKeys !== null) {
        if (!lockfileHasKey(newPackageKeys, refKeys.packageKey))
          problems.push(`${where} references missing package entry ${show(refKeys.packageKey)}`)
        if (usesSnapshotsSection && !lockfileHasKey(newSnapshotKeys, refKeys.snapshotKey))
          problems.push(`${where} references missing snapshot entry ${show(refKeys.snapshotKey)}`)
      }
      if (typeof entry.specifier === 'string') {
        const concreteVer = extractConcreteLockfileVersion(entry.version)
        const effectiveSpec = entry.specifier.startsWith('catalog:')
          ? (resolveCatalogSpecifier(doc, entry.specifier, key) ?? entry.specifier)
          : entry.specifier
        const applicableOverrides = resolveApplicableTopLevelOverrides(doc.overrides, key, effectiveSpec)
        if (applicableOverrides.length > 0) {
          const satisfied = applicableOverrides.some(ov =>
            !isSafeRegistrySpecifier(ov)
            || concreteVer === null
            || satisfiesSemverSpecifier(concreteVer, ov),
          )
          if (!satisfied)
            problems.push(`${where} resolves ${show(entry.version)}, which does not satisfy override ${show(applicableOverrides.join(' | '))}`)
        }
        else {
          const preservedNonRegistry = unchangedImporterEntry && !isSafeRegistrySpecifier(effectiveSpec)
          if (!preservedNonRegistry && concreteVer !== null && !satisfiesSemverSpecifier(concreteVer, effectiveSpec))
            problems.push(`${where} resolves ${show(entry.version)}, which does not satisfy specifier ${show(effectiveSpec)}`)
        }
      }
    }
    if (unchangedImporterEntry)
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

  // Verify retained manifest dependencies, specifiers, and resolved versions match the patched pnpm lockfile in both directions.
  const expectedOverrides = new Map<string, string>()
  const rootPnpmOverrides = options.importerManifestDeps?.get('.')?.pnpmOverrides
  if (rootPnpmOverrides) {
    for (const [selector, spec] of rootPnpmOverrides)
      expectedOverrides.set(selector, spec)
  }
  if (options.workspaceConfig?.overrides) {
    for (const [selector, spec] of options.workspaceConfig.overrides)
      expectedOverrides.set(selector, spec)
  }
  const mergedOverrides: JsonObject = {}
  const primaryDoc = newDocs[0]
  if (primaryDoc && isObject(primaryDoc.overrides)) {
    for (const [selector, spec] of Object.entries(primaryDoc.overrides))
      mergedOverrides[selector] = spec
  }
  for (const [selector, spec] of expectedOverrides)
    mergedOverrides[selector] = spec

  const oldAutoInstallPeers = oldDocs[0] && isObject(oldDocs[0].settings) && typeof oldDocs[0].settings.autoInstallPeers === 'boolean'
    ? oldDocs[0].settings.autoInstallPeers
    : undefined
  const nextAutoInstallPeers = primaryDoc && isObject(primaryDoc.settings) && typeof primaryDoc.settings.autoInstallPeers === 'boolean'
    ? primaryDoc.settings.autoInstallPeers
    : undefined
  const wsAutoInstallPeers = options.workspaceConfig?.autoInstallPeers
  if (wsAutoInstallPeers !== undefined && nextAutoInstallPeers !== undefined && wsAutoInstallPeers !== nextAutoInstallPeers) {
    problems.push(`${filePath}: settings.autoInstallPeers (${String(nextAutoInstallPeers)}) conflicts with workspace config (${String(wsAutoInstallPeers)})`)
  }
  else if (wsAutoInstallPeers === undefined && before !== null && oldAutoInstallPeers !== nextAutoInstallPeers && nextAutoInstallPeers === false) {
    problems.push(`${filePath}: disables settings.autoInstallPeers without workspace config authorization`)
  }
  const autoInstallPeers = wsAutoInstallPeers ?? oldAutoInstallPeers ?? nextAutoInstallPeers ?? true

  if (options.importerManifestDeps) {
    const rootDepSpecs = options.importerManifestDeps.get('.')
    for (const [importer, depSpecs] of options.importerManifestDeps) {
      const hasImporter = newDocs.some(doc =>
        isObject(doc.importers) ? Object.hasOwn(doc.importers, importer) : importer === '.',
      )
      if (!hasImporter) {
        problems.push(`${filePath}: missing importer entry ${show(importer)} for workspace manifest`)
        continue
      }
      const optionalSpecs = depSpecs.optionalDependencies
      const peerSpecs = depSpecs.peerDependencies
      const validatePnpmImporterEntry = (
        field: 'dependencies' | 'devDependencies' | 'optionalDependencies',
        depName: string,
        manifestSpec: string,
        lockInfo: { entry: Json, doc: JsonObject },
      ) => {
        if (!isObject(lockInfo.entry))
          return
        const lockSpec = typeof lockInfo.entry.specifier === 'string' ? lockInfo.entry.specifier : undefined
        const catalogSpec = manifestSpec.startsWith('catalog:')
          ? resolveCatalogSpecifier(lockInfo.doc, manifestSpec, depName)
          : null
        const effectiveSpec = catalogSpec ?? manifestSpec
        // pnpm 11+ records matching top-level override values directly as the importer specifier.
        const matchingOverrideSpecs = findMatchingTopLevelOverrideSpecs(mergedOverrides, depName, effectiveSpec, rootDepSpecs)
        const specMatches = lockSpec === manifestSpec
          || (catalogSpec !== null && lockSpec === catalogSpec)
          || (lockSpec !== undefined && matchingOverrideSpecs.includes(lockSpec))
        if (!specMatches)
          problems.push(`${filePath}: ${importer} ${field}.${depName} has stale specifier ${show(lockSpec)} (manifest declares ${show(manifestSpec)})`)
        const lockOld = oldImporters.get(JSON.stringify([0, importer, field, depName]))
        const isUnchangedNonRegistry = !isSafeRegistrySpecifier(effectiveSpec)
          && lockOld !== undefined
          && deepEqual(lockOld[1], lockInfo.entry)
        if (!isUnchangedNonRegistry && typeof lockInfo.entry.version === 'string') {
          const concreteVer = extractConcreteLockfileVersion(lockInfo.entry.version)
          const applicableOverrides = resolveApplicableTopLevelOverrides(mergedOverrides, depName, effectiveSpec, rootDepSpecs)
          if (applicableOverrides.length > 0) {
            const satisfied = applicableOverrides.some(ov =>
              !isSafeRegistrySpecifier(ov)
              || concreteVer === null
              || satisfiesSemverSpecifier(concreteVer, ov),
            )
            if (!satisfied)
              problems.push(`${filePath}: ${importer} ${field}.${depName} resolves stale version ${show(lockInfo.entry.version)} for override ${show(applicableOverrides.join(' | '))}`)
          }
          else if (
            concreteVer !== null
            && !satisfiesSemverSpecifier(concreteVer, effectiveSpec)
          ) {
            problems.push(`${filePath}: ${importer} ${field}.${depName} resolves stale version ${show(lockInfo.entry.version)} for manifest specifier ${show(effectiveSpec)}`)
          }
        }
      }
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
        const declared = depSpecs[field]
        const present = newImporterDeps.get(importer)?.get(field)
        if (declared && declared.size > 0) {
          for (const [depName, manifestSpec] of declared) {
            if (field === 'dependencies' && optionalSpecs?.has(depName))
              continue
            const lockInfo = present?.get(depName)
            if (!lockInfo) {
              problems.push(`${filePath}: ${importer} ${field} is missing retained manifest dependency ${show(depName)}`)
              continue
            }
            validatePnpmImporterEntry(field, depName, manifestSpec, lockInfo)
          }
        }
        // When `autoInstallPeers` is enabled, required (non-optional) peerDependencies not already
        // declared in direct/dev/optional dependencies must remain locked in `dependencies`.
        const validatedPeers = new Set<string>()
        if (field === 'dependencies' && autoInstallPeers && peerSpecs && peerSpecs.size > 0) {
          for (const [peerName, peerSpec] of peerSpecs) {
            if (
              depSpecs.optionalPeerDependencies?.has(peerName)
              || depSpecs.dependencies?.has(peerName)
              || depSpecs.devDependencies?.has(peerName)
              || optionalSpecs?.has(peerName)
            ) {
              continue
            }
            validatedPeers.add(peerName)
            const lockInfo = present?.get(peerName)
            if (!lockInfo) {
              problems.push(`${filePath}: ${importer} dependencies is missing auto-installed peer dependency ${show(peerName)}`)
              continue
            }
            validatePnpmImporterEntry('dependencies', peerName, peerSpec, lockInfo)
          }
        }
        // Check reverse direction: lockfile must not retain dependencies removed from the staged manifest,
        // while allowing auto-installed peerDependencies in `dependencies` when `autoInstallPeers` is enabled.
        if (present) {
          for (const [lockDepName, lockInfo] of present) {
            if (validatedPeers.has(lockDepName))
              continue
            const declaredInField = declared?.has(lockDepName) === true
              && !(field === 'dependencies' && optionalSpecs?.has(lockDepName))
            if (declaredInField)
              continue
            if (
              field === 'dependencies'
              && autoInstallPeers
              && peerSpecs?.has(lockDepName) === true
              && !depSpecs.devDependencies?.has(lockDepName)
              && !optionalSpecs?.has(lockDepName)
            ) {
              validatePnpmImporterEntry('dependencies', lockDepName, peerSpecs.get(lockDepName)!, lockInfo)
              continue
            }
            problems.push(`${filePath}: ${importer} ${field}.${lockDepName} is stale (removed from manifest)`)
          }
        }
      }
    }
  }
  else if (before !== null) {
    for (const [, [, , importer, field, key]] of oldImporters) {
      if (!newImporterDeps.get(importer)?.get(field)?.has(key))
        problems.push(`${filePath}: ${importer} ${field} removes baseline dependency ${show(key)} without manifest verification`)
    }
  }

  // Verify staged workspace overrides/catalogs and root package.json pnpm.overrides match the pnpm lockfile
  // and that locked packages/edges satisfy active overrides.
  if (primaryDoc) {
    const lockOverrides = isObject(primaryDoc.overrides) ? primaryDoc.overrides : {}
    for (const [selector, spec] of expectedOverrides) {
      if (lockOverrides[selector] !== spec)
        problems.push(`${filePath}: overrides.${selector} is ${show(lockOverrides[selector])}, which does not match staged config ${show(spec)}`)
    }
    if (options.workspaceConfig !== undefined) {
      for (const selector of Object.keys(lockOverrides)) {
        if (!expectedOverrides.has(selector))
          problems.push(`${filePath}: overrides.${selector} is stale (not declared in staged config)`)
      }
    }
    else if (before !== null && options.importerManifestDeps?.has('.')) {
      const oldLockOverrides = oldDocs[0] && isObject(oldDocs[0].overrides) ? oldDocs[0].overrides : {}
      for (const selector of Object.keys(lockOverrides)) {
        if (!expectedOverrides.has(selector) && !Object.hasOwn(oldLockOverrides, selector))
          problems.push(`${filePath}: overrides.${selector} is not declared in staged config`)
      }
    }
    for (const [selector, rawSpec] of Object.entries(mergedOverrides)) {
      if (typeof rawSpec !== 'string' || rawSpec.startsWith('$') || rawSpec === '-' || !isSafeRegistrySpecifier(rawSpec))
        continue
      const targetAlias = aliasTarget(rawSpec)
      if (!selector.includes('>')) {
        const { pkgName, selectorRange } = splitOverrideSelector(selector)
        if (targetAlias === null) {
          for (const pkgKey of newPackageKeys) {
            if (lockfileEntryParentPackage(pkgKey) !== pkgName)
              continue
            const pkgVer = extractConcreteLockfileVersion(pkgKey)
            if (pkgVer === null)
              continue
            if (selectorRange === null) {
              if (!satisfiesSemverSpecifier(pkgVer, rawSpec))
                problems.push(`${filePath}: locked package ${show(pkgKey)} does not satisfy override ${selector}: ${show(rawSpec)}`)
            }
            else if (satisfiesSemverSpecifier(pkgVer, selectorRange) && !satisfiesSemverSpecifier(pkgVer, rawSpec)) {
              problems.push(`${filePath}: locked package ${show(pkgKey)} does not satisfy versioned override ${selector}: ${show(rawSpec)}`)
            }
          }
        }
      }
      else if (targetAlias === null) {
        const parts = selector.split('>')
        if (parts.length === 2) {
          const parentInfo = splitOverrideSelector(parts[0]!.trim())
          const childInfo = splitOverrideSelector(parts[1]!.trim())
          for (const edge of lockfilePackageDependencies(newDocs)) {
            if (edge.parentPkg !== parentInfo.pkgName || edge.name?.toLowerCase() !== childInfo.pkgName || typeof edge.version !== 'string')
              continue
            if (parentInfo.selectorRange !== null && edge.entryKey !== null) {
              const parentVer = extractConcreteLockfileVersion(edge.entryKey)
              if (parentVer === null || !satisfiesSemverSpecifier(parentVer, parentInfo.selectorRange))
                continue
            }
            const childVer = extractConcreteLockfileVersion(edge.version)
            if (childVer === null)
              continue
            if (childInfo.selectorRange === null) {
              if (!satisfiesSemverSpecifier(childVer, rawSpec))
                problems.push(`${filePath}: ${edge.where} resolves ${show(edge.version)}, which does not satisfy override ${selector}: ${show(rawSpec)}`)
            }
            else if (satisfiesSemverSpecifier(childVer, childInfo.selectorRange) && !satisfiesSemverSpecifier(childVer, rawSpec)) {
              problems.push(`${filePath}: ${edge.where} resolves ${show(edge.version)}, which does not satisfy override ${selector}: ${show(rawSpec)}`)
            }
          }
        }
      }
    }
    const lockCatalogs = isObject(primaryDoc.catalogs) ? primaryDoc.catalogs : {}
    const checkCatalogMap = (catName: string, stagedCatalog: ReadonlyMap<string, string>) => {
      const lockCat = lockCatalogs[catName]
      if (!isObject(lockCat))
        return
      for (const [pkgName, stagedSpec] of stagedCatalog) {
        const lockEntry = lockCat[pkgName]
        if (!isObject(lockEntry))
          continue
        if (lockEntry.specifier !== stagedSpec)
          problems.push(`${filePath}: catalogs.${catName}.${pkgName} has stale specifier ${show(lockEntry.specifier)} (workspace config declares ${show(stagedSpec)})`)
        if (typeof lockEntry.version === 'string') {
          const concreteVer = extractConcreteLockfileVersion(lockEntry.version)
          const applicableOverrides = resolveApplicableTopLevelOverrides(mergedOverrides, pkgName, stagedSpec, options.importerManifestDeps?.get('.'))
          if (applicableOverrides.length > 0) {
            const satisfied = applicableOverrides.some(ov =>
              !isSafeRegistrySpecifier(ov)
              || concreteVer === null
              || satisfiesSemverSpecifier(concreteVer, ov),
            )
            if (!satisfied)
              problems.push(`${filePath}: catalogs.${catName}.${pkgName} resolves stale version ${show(lockEntry.version)} for override ${show(applicableOverrides.join(' | '))}`)
          }
          else if (concreteVer !== null && isSafeRegistrySpecifier(stagedSpec) && !satisfiesSemverSpecifier(concreteVer, stagedSpec)) {
            problems.push(`${filePath}: catalogs.${catName}.${pkgName} resolves stale version ${show(lockEntry.version)} for specifier ${show(stagedSpec)}`)
          }
        }
      }
    }
    if (options.workspaceConfig) {
      if (options.workspaceConfig.catalog)
        checkCatalogMap('default', options.workspaceConfig.catalog)
      if (options.workspaceConfig.catalogs) {
        for (const [catName, stagedCat] of options.workspaceConfig.catalogs)
          checkCatalogMap(catName, stagedCat)
      }
      // Check reverse direction: lockfile must not retain catalog entries removed from workspace config.
      for (const [catName, lockCat] of Object.entries(lockCatalogs)) {
        if (!isObject(lockCat))
          continue
        const stagedCat = catName === 'default'
          ? options.workspaceConfig.catalog
          : options.workspaceConfig.catalogs?.get(catName)
        for (const pkgName of Object.keys(lockCat)) {
          if (!stagedCat?.has(pkgName))
            problems.push(`${filePath}: catalogs.${catName}.${pkgName} is stale (removed from workspace config)`)
        }
      }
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

const TRUSTED_NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'

function isAllowedNpmRegistryResolvedUrl(
  resolved: unknown,
  expectedPackage: string,
  expectedVersion: string | null,
): boolean {
  if (typeof resolved !== 'string' || expectedVersion === null)
    return false
  const concreteVersion = extractConcreteLockfileVersion(expectedVersion)
  if (concreteVersion === null)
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
    || parsed.search !== ''
    || parsed.hash !== ''
    || parsed.origin.toLowerCase() !== TRUSTED_NPM_REGISTRY_ORIGIN
  ) {
    return false
  }
  const dashIdx = parsed.pathname.indexOf('/-/')
  if (dashIdx === -1 || !parsed.pathname.endsWith('.tgz'))
    return false
  let decodedPrefix: string
  let decodedTarball: string
  try {
    decodedPrefix = decodeURIComponent(parsed.pathname.slice(0, dashIdx)).toLowerCase()
    decodedTarball = decodeURIComponent(parsed.pathname.slice(dashIdx + 3))
  }
  catch {
    return false
  }
  if (decodedPrefix !== `/${expectedPackage}`)
    return false
  const unscoped = expectedPackage.includes('/')
    ? expectedPackage.slice(expectedPackage.indexOf('/') + 1)
    : expectedPackage
  const expectedPrefix = `${unscoped}-`
  if (decodedTarball.slice(0, expectedPrefix.length).toLowerCase() !== expectedPrefix)
    return false
  const versionSuffix = decodedTarball.slice(expectedPrefix.length)
  if (versionSuffix === `${concreteVersion}.tgz`)
    return true
  const withoutBuild = concreteVersion.includes('+') ? concreteVersion.slice(0, concreteVersion.indexOf('+')) : null
  return withoutBuild !== null && versionSuffix === `${withoutBuild}.tgz`
}

function npmLockResolvePackageEntry(
  packages: JsonObject,
  ownerKey: string,
  depName: string,
): JsonObject | null {
  const parts = ownerKey.length > 0 ? ownerKey.split('/') : []
  for (let i = parts.length; i >= 0; i--) {
    if (i > 0 && parts[i - 1] === 'node_modules')
      continue
    const candidate = i === 0
      ? `node_modules/${depName}`
      : `${parts.slice(0, i).join('/')}/node_modules/${depName}`
    if (Object.hasOwn(packages, candidate) && isObject(packages[candidate]))
      return packages[candidate]
  }
  return null
}

function npmLockHasResolvedPackage(
  packages: JsonObject,
  ownerKey: string,
  depName: string,
): boolean {
  return npmLockResolvePackageEntry(packages, ownerKey, depName) !== null
}

function npmDepScopesHavePackage(
  scopes: readonly JsonObject[],
  depName: string,
): boolean {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!
    if (Object.hasOwn(scope, depName) && isObject(scope[depName]))
      return true
  }
  return false
}

export function checkNpmLockfileChange(
  filePath: string,
  before: string | null,
  after: string | null,
  options: ManifestGuardOptions = {},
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

  const problems: string[] = []
  const oldPackages = isObject(old.packages) ? old.packages : {}

  // Require the version-appropriate dependency graph section to remain intact.
  if (next.lockfileVersion >= 2) {
    if (!isObject(next.packages) || (Object.keys(oldPackages).length > 0 && Object.keys(next.packages).length === 0))
      problems.push(`${filePath}: missing required packages graph for lockfileVersion ${next.lockfileVersion}`)
  }
  else if (next.lockfileVersion === 1) {
    const oldDeps = isObject(old.dependencies) ? old.dependencies : {}
    const rootManifest = options.importerManifestDeps?.get('.')
    const manifestConfirmsEmpty = rootManifest !== undefined
      && (rootManifest.dependencies?.size ?? 0) === 0
      && (rootManifest.devDependencies?.size ?? 0) === 0
      && (rootManifest.optionalDependencies?.size ?? 0) === 0
    if (!isObject(next.dependencies) || (!manifestConfirmsEmpty && Object.keys(oldDeps).length > 0 && Object.keys(next.dependencies).length === 0))
      problems.push(`${filePath}: missing required dependencies graph for lockfileVersion 1`)
  }

  // Validate lockfile v2/v3 `packages` entries and dependency resolution.
  if (next.packages !== undefined && isObject(next.packages)) {
    const nextPackages = next.packages
    for (const [pkgKey, entry] of Object.entries(nextPackages)) {
      const oldEntry = oldPackages[pkgKey]
      const unchanged = Object.hasOwn(oldPackages, pkgKey) && deepEqual(oldEntry, entry)
      if (!isObject(entry)) {
        if (!unchanged)
          problems.push(`${filePath}: packages.${pkgKey} is not an object`)
        continue
      }
      const optionalSet = isObject(entry.optionalDependencies)
        ? new Set(Object.keys(entry.optionalDependencies))
        : new Set<string>()
      const keyPkg = npmLockNodeModulesPackage(pkgKey)
      if (keyPkg === null) {
        // Every required dependency declared by an importer in `packages` must resolve in `packages`
        // and satisfy its declared specifier unless overridden by the root manifest.
        const importerKey = pkgKey === '' ? '.' : pkgKey
        const importerOverridden = options.importerManifestDeps?.get(importerKey)?.overriddenDeps
          ?? options.importerManifestDeps?.get('.')?.overriddenDeps
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
          if (!isObject(entry[field]))
            continue
          for (const [depName, lockSpec] of Object.entries(entry[field])) {
            if (field === 'dependencies' && optionalSet.has(depName))
              continue
            const resolvedEntry = npmLockResolvePackageEntry(nextPackages, pkgKey, depName)
            if (!resolvedEntry) {
              if (field !== 'optionalDependencies')
                problems.push(`${filePath}: packages.${pkgKey || '(root)'}.${field}.${depName} is missing resolved package entry`)
            }
            else if (
              typeof lockSpec === 'string'
              && !importerOverridden?.has(depName.toLowerCase())
            ) {
              if (!isSafeRegistrySpecifier(lockSpec)) {
                const oldField = isObject(oldEntry) && isObject(oldEntry[field]) ? oldEntry[field] : {}
                const oldResolvedEntry = npmLockResolvePackageEntry(oldPackages, pkgKey, depName)
                const preservedSource = oldField[depName] === lockSpec
                  && oldResolvedEntry !== null
                  && deepEqual(oldResolvedEntry, resolvedEntry)
                  && (!/^https?:\/\//i.test(lockSpec) || resolvedEntry.resolved === lockSpec)
                if (!preservedSource)
                  problems.push(`${filePath}: packages.${pkgKey || '(root)'}.${field}.${depName} has mismatched non-registry source ${show(lockSpec)}`)
              }
              else if (
                typeof resolvedEntry.version === 'string'
                && !satisfiesSemverSpecifier(resolvedEntry.version, lockSpec)
              ) {
                problems.push(`${filePath}: packages.${pkgKey || '(root)'}.${field}.${depName} resolves stale version ${show(resolvedEntry.version)} for specifier ${show(lockSpec)}`)
              }
            }
          }
        }
      }
      else if (entry.inBundle !== true && entry.extraneous !== true && isObject(entry.dependencies)) {
        for (const depName of Object.keys(entry.dependencies)) {
          if (optionalSet.has(depName))
            continue
          if (
            !npmLockHasResolvedPackage(nextPackages, pkgKey, depName)
            && (before === null || !unchanged || npmLockHasResolvedPackage(oldPackages, pkgKey, depName))
          ) {
            problems.push(`${filePath}: packages.${pkgKey}.dependencies.${depName} is missing resolved package entry`)
          }
        }
      }
      if (unchanged)
        continue
      if (entry.link === true)
        problems.push(`${filePath}: packages.${pkgKey} adds untrusted link entry`)
      if (keyPkg !== null) {
        const oldAlias = isObject(oldEntry) && typeof oldEntry.name === 'string' ? oldEntry.name.toLowerCase() : keyPkg
        const nextAlias = typeof entry.name === 'string' ? entry.name.toLowerCase() : keyPkg
        if (nextAlias !== oldAlias)
          problems.push(`${filePath}: packages.${pkgKey} swaps package from ${show(oldAlias)} to ${show(nextAlias)}`)
        if (entry.resolved !== undefined) {
          const expectedVersion = typeof entry.version === 'string' ? entry.version : null
          if (!isAllowedNpmRegistryResolvedUrl(entry.resolved, oldAlias, expectedVersion))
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

  // Validate lockfile v1/v2 `dependencies` tree.
  const checkDepTree = (
    where: string,
    oldDeps: unknown,
    nextDeps: unknown,
    oldScopes: readonly JsonObject[],
    nextScopes: readonly JsonObject[],
  ) => {
    if (nextDeps === undefined)
      return
    if (!isObject(nextDeps)) {
      problems.push(`${where} is not an object`)
      return
    }
    const oldMap = isObject(oldDeps) ? oldDeps : {}
    const currentOldScopes = [...oldScopes, oldMap]
    const currentNextScopes = [...nextScopes, nextDeps]
    for (const [name, entry] of Object.entries(nextDeps)) {
      const oldEntry = oldMap[name]
      const unchanged = Object.hasOwn(oldMap, name) && deepEqual(oldEntry, entry)
      if (!isObject(entry)) {
        if (!unchanged)
          problems.push(`${where}.${name} is not an object`)
        continue
      }
      const childNextScopes = isObject(entry.dependencies) ? [...currentNextScopes, entry.dependencies] : currentNextScopes
      const childOldScopes = isObject(oldEntry) && isObject(oldEntry.dependencies)
        ? [...currentOldScopes, oldEntry.dependencies]
        : currentOldScopes
      if (entry.optional !== true && isObject(entry.requires)) {
        for (const reqName of Object.keys(entry.requires)) {
          if (
            !npmDepScopesHavePackage(childNextScopes, reqName)
            && (before === null || !unchanged || npmDepScopesHavePackage(childOldScopes, reqName))
          ) {
            problems.push(`${where}.${name}.requires.${reqName} is missing resolved dependency entry`)
          }
        }
      }
      if (!unchanged) {
        const expectedPkg = isObject(oldEntry) ? installedPackage(name, oldEntry.version) : name.toLowerCase()
        if (typeof entry.version !== 'string' || entry.version.trim().length === 0) {
          problems.push(`${where}.${name} is missing valid locked version`)
        }
        else if (!isSafeRegistrySpecifier(entry.version)) {
          problems.push(`${where}.${name} has untrusted non-registry version ${show(entry.version)}`)
        }
        else {
          const actualPkg = installedPackage(name, entry.version)
          if (actualPkg !== expectedPkg)
            problems.push(`${where}.${name} swaps package from ${show(expectedPkg)} to ${show(actualPkg)}`)
        }
        if (entry.resolved !== undefined) {
          const expectedVersion = typeof entry.version === 'string' ? entry.version : null
          if (!isAllowedNpmRegistryResolvedUrl(entry.resolved, expectedPkg, expectedVersion))
            problems.push(`${where}.${name} resolves untrusted URL ${show(entry.resolved)}`)
          if (typeof entry.integrity !== 'string' || entry.integrity.trim().length === 0)
            problems.push(`${where}.${name} is missing registry integrity`)
        }
      }
      if (entry.dependencies !== undefined)
        checkDepTree(`${where}.${name}.dependencies`, isObject(oldEntry) ? oldEntry.dependencies : undefined, entry.dependencies, currentOldScopes, currentNextScopes)
    }
  }
  if (next.dependencies !== undefined)
    checkDepTree(`${filePath}: dependencies`, old.dependencies, next.dependencies, [], [])

  // Validate retained manifest dependencies, specifiers, overrides, and resolved versions against the patched npm lockfile graph.
  if (options.importerManifestDeps) {
    const rootDepSpecs = options.importerManifestDeps.get('.')
    const rootNpmOverridesObj: JsonObject = {}
    if (rootDepSpecs?.npmOverrides) {
      for (const [selector, spec] of rootDepSpecs.npmOverrides)
        rootNpmOverridesObj[selector] = spec
    }
    for (const [importer, depSpecs] of options.importerManifestDeps) {
      const npmImporterKey = importer === '.' ? '' : importer
      const optionalSpecs = depSpecs.optionalDependencies
      if (next.lockfileVersion >= 2 && isObject(next.packages)) {
        const importerEntry = next.packages[npmImporterKey]
        if (!isObject(importerEntry)) {
          problems.push(`${filePath}: missing importer entry ${show(npmImporterKey || '(root)')} for retained manifest`)
          continue
        }
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
          const declared = depSpecs[field]
          const lockField = isObject(importerEntry[field]) ? importerEntry[field] : {}
          if (declared && declared.size > 0) {
            for (const [depName, manifestSpec] of declared) {
              if (field === 'dependencies' && optionalSpecs?.has(depName))
                continue
              if (!Object.hasOwn(lockField, depName)) {
                problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field} is missing retained manifest dependency ${show(depName)}`)
                continue
              }
              if (lockField[depName] !== manifestSpec)
                problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field}.${depName} has stale specifier ${show(lockField[depName])} (manifest declares ${show(manifestSpec)})`)
              const resolvedEntry = npmLockResolvePackageEntry(next.packages, npmImporterKey, depName)
              if (resolvedEntry) {
                const applicableOverrides = resolveApplicableTopLevelOverrides(rootNpmOverridesObj, depName, manifestSpec, rootDepSpecs)
                if (applicableOverrides.length > 0) {
                  const satisfied = applicableOverrides.some(ov =>
                    !isSafeRegistrySpecifier(ov)
                    || typeof resolvedEntry.version !== 'string'
                    || satisfiesSemverSpecifier(resolvedEntry.version, ov),
                  )
                  if (!satisfied) {
                    problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field}.${depName} resolves stale version ${show(resolvedEntry.version)} for override ${show(applicableOverrides.join(' | '))}`)
                  }
                }
                else {
                  if (!isSafeRegistrySpecifier(manifestSpec)) {
                    const oldImporterEntry = oldPackages[npmImporterKey]
                    const oldField = isObject(oldImporterEntry) && isObject(oldImporterEntry[field]) ? oldImporterEntry[field] : {}
                    const oldResolvedEntry = npmLockResolvePackageEntry(oldPackages, npmImporterKey, depName)
                    const preservedSource = oldField[depName] === manifestSpec
                      && oldResolvedEntry !== null
                      && deepEqual(oldResolvedEntry, resolvedEntry)
                      && (!/^https?:\/\//i.test(manifestSpec) || resolvedEntry.resolved === manifestSpec)
                    if (!preservedSource)
                      problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field}.${depName} has mismatched non-registry source ${show(manifestSpec)}`)
                  }
                  else if (
                    typeof resolvedEntry.version === 'string'
                    && !satisfiesSemverSpecifier(resolvedEntry.version, manifestSpec)
                  ) {
                    problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field}.${depName} resolves stale version ${show(resolvedEntry.version)} for manifest specifier ${show(manifestSpec)}`)
                  }
                }
              }
            }
          }
          // Check reverse direction: lockfile importer must not retain dependencies removed from the staged manifest.
          for (const lockDepName of Object.keys(lockField)) {
            const declaredInField = declared?.has(lockDepName) === true
              && !(field === 'dependencies' && optionalSpecs?.has(lockDepName))
            if (!declaredInField)
              problems.push(`${filePath}: packages.${npmImporterKey || '(root)'}.${field}.${lockDepName} is stale (removed from manifest)`)
          }
        }
      }
      if (next.lockfileVersion <= 2 && importer === '.' && isObject(next.dependencies)) {
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
          const declared = depSpecs[field]
          if (!declared || declared.size === 0)
            continue
          for (const [depName, manifestSpec] of declared) {
            if (field === 'dependencies' && optionalSpecs?.has(depName))
              continue
            const depEntry = next.dependencies[depName]
            if (!isObject(depEntry)) {
              if (field !== 'optionalDependencies')
                problems.push(`${filePath}: dependencies is missing retained manifest dependency ${show(depName)}`)
              continue
            }
            const applicableOverrides = resolveApplicableTopLevelOverrides(rootNpmOverridesObj, depName, manifestSpec, rootDepSpecs)
            if (applicableOverrides.length > 0) {
              if (typeof depEntry.version !== 'string' || depEntry.version.trim().length === 0) {
                problems.push(`${filePath}: dependencies.${depName} is missing valid locked version`)
              }
              else {
                const concreteVer = extractConcreteLockfileVersion(depEntry.version)
                const satisfied = applicableOverrides.some(ov =>
                  !isSafeRegistrySpecifier(ov)
                  || (concreteVer !== null && satisfiesSemverSpecifier(concreteVer, ov)),
                )
                if (!satisfied)
                  problems.push(`${filePath}: dependencies.${depName} resolves stale version ${show(depEntry.version)} for override ${show(applicableOverrides.join(' | '))}`)
              }
            }
            else {
              if (typeof depEntry.version !== 'string' || depEntry.version.trim().length === 0) {
                problems.push(`${filePath}: dependencies.${depName} is missing valid locked version`)
              }
              else if (isSafeRegistrySpecifier(manifestSpec)) {
                const concreteVer = extractConcreteLockfileVersion(depEntry.version)
                if (concreteVer === null || !satisfiesSemverSpecifier(concreteVer, manifestSpec))
                  problems.push(`${filePath}: dependencies.${depName} resolves stale version ${show(depEntry.version)} for manifest specifier ${show(manifestSpec)}`)
              }
            }
          }
        }
      }
    }

    // Validate all locked npm packages against staged root npm `overrides` / `resolutions`.
    if (rootDepSpecs?.npmOverrides && rootDepSpecs.npmOverrides.size > 0) {
      for (const [selector, rawTarget] of rootDepSpecs.npmOverrides) {
        const resolvedTarget = resolveDollarOverrideRef(rawTarget, rootDepSpecs)
        if (resolvedTarget === null || !isSafeRegistrySpecifier(resolvedTarget) || aliasTarget(resolvedTarget) !== null)
          continue
        const { pkgName, selectorRange } = splitOverrideSelector(selector)
        if (next.lockfileVersion >= 2 && isObject(next.packages)) {
          for (const [pkgKey, pkgEntry] of Object.entries(next.packages)) {
            if (npmLockNodeModulesPackage(pkgKey) !== pkgName || !isObject(pkgEntry) || typeof pkgEntry.version !== 'string')
              continue
            if (selectorRange === null) {
              if (!satisfiesSemverSpecifier(pkgEntry.version, resolvedTarget))
                problems.push(`${filePath}: packages.${pkgKey} resolves ${show(pkgEntry.version)}, which does not satisfy override ${selector}: ${show(resolvedTarget)}`)
            }
            else if (satisfiesSemverSpecifier(pkgEntry.version, selectorRange) && !satisfiesSemverSpecifier(pkgEntry.version, resolvedTarget)) {
              problems.push(`${filePath}: packages.${pkgKey} resolves ${show(pkgEntry.version)}, which does not satisfy versioned override ${selector}: ${show(resolvedTarget)}`)
            }
          }
        }
        if (next.lockfileVersion <= 2 && isObject(next.dependencies)) {
          const checkV1Overrides = (where: string, depsObj: JsonObject) => {
            for (const [depName, depEntry] of Object.entries(depsObj)) {
              if (!isObject(depEntry))
                continue
              if (depName.toLowerCase() === pkgName && typeof depEntry.version === 'string') {
                const concreteVer = extractConcreteLockfileVersion(depEntry.version)
                if (concreteVer !== null) {
                  if (selectorRange === null) {
                    if (!satisfiesSemverSpecifier(concreteVer, resolvedTarget))
                      problems.push(`${where}.${depName} resolves ${show(depEntry.version)}, which does not satisfy override ${selector}: ${show(resolvedTarget)}`)
                  }
                  else if (satisfiesSemverSpecifier(concreteVer, selectorRange) && !satisfiesSemverSpecifier(concreteVer, resolvedTarget)) {
                    problems.push(`${where}.${depName} resolves ${show(depEntry.version)}, which does not satisfy versioned override ${selector}: ${show(resolvedTarget)}`)
                  }
                }
              }
              if (isObject(depEntry.dependencies))
                checkV1Overrides(`${where}.${depName}.dependencies`, depEntry.dependencies)
            }
          }
          checkV1Overrides(`${filePath}: dependencies`, next.dependencies)
        }
      }
    }
    if (rootDepSpecs?.npmNestedOverrides && rootDepSpecs.npmNestedOverrides.length > 0 && next.lockfileVersion >= 2 && isObject(next.packages)) {
      for (const rule of rootDepSpecs.npmNestedOverrides) {
        const resolvedTarget = resolveDollarOverrideRef(rule.target, rootDepSpecs)
        if (resolvedTarget === null || !isSafeRegistrySpecifier(resolvedTarget) || aliasTarget(resolvedTarget) !== null)
          continue
        for (const [pkgKey, pkgEntry] of Object.entries(next.packages)) {
          if (npmLockNodeModulesPackage(pkgKey) !== rule.parent || !isObject(pkgEntry))
            continue
          if (rule.parentRange !== null && (typeof pkgEntry.version !== 'string' || !satisfiesSemverSpecifier(pkgEntry.version, rule.parentRange)))
            continue
          const parentDeclaresChild = (isObject(pkgEntry.dependencies) && Object.hasOwn(pkgEntry.dependencies, rule.child))
            || (isObject(pkgEntry.optionalDependencies) && Object.hasOwn(pkgEntry.optionalDependencies, rule.child))
          if (!parentDeclaresChild)
            continue
          const childEntry = npmLockResolvePackageEntry(next.packages, pkgKey, rule.child)
          if (!childEntry || typeof childEntry.version !== 'string')
            continue
          if (rule.childRange === null) {
            if (!satisfiesSemverSpecifier(childEntry.version, resolvedTarget))
              problems.push(`${filePath}: packages.${pkgKey} -> ${rule.child} resolves ${show(childEntry.version)}, which does not satisfy override ${show(resolvedTarget)}`)
          }
          else if (satisfiesSemverSpecifier(childEntry.version, rule.childRange) && !satisfiesSemverSpecifier(childEntry.version, resolvedTarget)) {
            problems.push(`${filePath}: packages.${pkgKey} -> ${rule.child} resolves ${show(childEntry.version)}, which does not satisfy versioned override ${show(resolvedTarget)}`)
          }
        }
      }
    }
  }
  else if (before !== null) {
    if (next.lockfileVersion >= 2 && isObject(next.packages)) {
      for (const [pkgKey, oldEntry] of Object.entries(oldPackages)) {
        if (npmLockNodeModulesPackage(pkgKey) !== null || !isObject(oldEntry))
          continue
        const nextEntry = next.packages[pkgKey]
        if (!isObject(nextEntry)) {
          problems.push(`${filePath}: removes baseline importer ${show(pkgKey || '(root)')}`)
          continue
        }
        const oldOptional = isObject(oldEntry.optionalDependencies)
          ? new Set(Object.keys(oldEntry.optionalDependencies))
          : new Set<string>()
        for (const field of ['dependencies', 'devDependencies'] as const) {
          if (!isObject(oldEntry[field]))
            continue
          const nextField = isObject(nextEntry[field]) ? nextEntry[field] : {}
          for (const depName of Object.keys(oldEntry[field])) {
            if (oldOptional.has(depName))
              continue
            if (!Object.hasOwn(nextField, depName))
              problems.push(`${filePath}: packages.${pkgKey || '(root)'}.${field} removes baseline dependency ${show(depName)} without manifest verification`)
          }
        }
      }
    }
    else if (next.lockfileVersion === 1 && isObject(old.dependencies) && isObject(next.dependencies)) {
      for (const [depName, oldEntry] of Object.entries(old.dependencies)) {
        if (isObject(oldEntry) && oldEntry.optional === true)
          continue
        if (!Object.hasOwn(next.dependencies, depName) || !isObject(next.dependencies[depName]))
          problems.push(`${filePath}: dependencies removes baseline dependency ${show(depName)} without manifest verification`)
      }
    }
  }

  return problems
}

export interface SymlinkAliasedPath {
  /** Logical path accessed through the symlink (e.g. `package.json` or `.github/workflows/ci.yml`). */
  effectivePath: string
  /** Underlying target path in the base tree (null if absent or escaping). */
  beforeTargetPath: string | null
  /** Underlying target path in the staged tree (null if absent or escaping). */
  afterTargetPath: string | null
  /** Representative changed path in the patch that triggered this alias. */
  targetPath: string
  /** True when the symlink chain escapes the repository root or loops. */
  escaped: boolean
  /** True when the symlink alias scan hit an expansion/propagation limit and could not finish. */
  truncated?: boolean
}

const MAX_SYMLINK_EXPANSIONS = 40

/**
 * Resolves a repo-relative `logicalPath` component-by-component through tracked Git symlinks,
 * recording every intermediate symlink traversed and detecting loops or repo-root escapes.
 */
export function resolvePathThroughSymlinks(
  logicalPath: string,
  symlinks: ReadonlyMap<string, string>,
): { resolved: string | null, traversedLinks: string[], escaped: boolean, limitExceeded?: boolean } {
  const normalized = logicalPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const queue = normalized.split('/').filter(Boolean)
  const resolvedParts: string[] = []
  const traversedLinks: string[] = []
  let expansions = 0
  while (queue.length > 0) {
    const seg = queue.shift()!
    if (seg === '.')
      continue
    if (seg === '..') {
      if (resolvedParts.length === 0)
        return { resolved: null, traversedLinks, escaped: true }
      resolvedParts.pop()
      continue
    }
    resolvedParts.push(seg)
    const currentPath = resolvedParts.join('/')
    const linkTarget = symlinks.get(currentPath)
    if (linkTarget !== undefined) {
      traversedLinks.push(currentPath)
      expansions++
      if (expansions > MAX_SYMLINK_EXPANSIONS)
        return { resolved: null, traversedLinks, escaped: true, limitExceeded: true }
      if (linkTarget.length === 0 || linkTarget.startsWith('/'))
        return { resolved: null, traversedLinks, escaped: true }
      resolvedParts.pop()
      const targetSegs = linkTarget.replace(/\\/g, '/').split('/').filter(Boolean)
      queue.unshift(...targetSegs)
    }
  }
  return {
    resolved: resolvedParts.join('/'),
    traversedLinks,
    escaped: false,
  }
}

/**
 * Compares resolved entries across base (`headSymlinks`) and staged (`stagedSymlinks`) trees so
 * protected-path and manifest guards detect edits to symlink targets, descendant files inside
 * symlinked directories (including when a directory symlink changes target), AND changes to any
 * intermediate symlink in a chain.
 */
export function resolveSymlinkAliasedPaths(
  changedPaths: readonly string[],
  headSymlinks: ReadonlyMap<string, string>,
  stagedSymlinks: ReadonlyMap<string, string> = headSymlinks,
  headTreePaths: readonly string[] = [],
  stagedTreePaths: readonly string[] = [],
): SymlinkAliasedPath[] {
  if (changedPaths.length === 0 || (headSymlinks.size === 0 && stagedSymlinks.size === 0))
    return []
  const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const normalizedChanged = changedPaths.map(normalizePath)
  const changedSet = new Set(normalizedChanged)
  const normalizedHeadTree = headTreePaths.map(normalizePath)
  const normalizedStagedTree = stagedTreePaths.map(normalizePath)
  const allLinks = new Set<string>([...headSymlinks.keys(), ...stagedSymlinks.keys()])
  const results: SymlinkAliasedPath[] = []
  const seen = new Set<string>()
  const addAlias = (alias: SymlinkAliasedPath) => {
    const key = `${alias.effectivePath}\0${alias.beforeTargetPath ?? ''}\0${alias.afterTargetPath ?? ''}\0${alias.escaped}\0${alias.truncated === true}`
    if (!seen.has(key)) {
      seen.add(key)
      results.push(alias)
    }
  }

  const linkInfos = [...allLinks].map((rawLinkPath) => {
    const linkPath = normalizePath(rawLinkPath)
    const inHead = headSymlinks.has(rawLinkPath)
    const inStaged = stagedSymlinks.has(rawLinkPath)
    const headRes = inHead
      ? resolvePathThroughSymlinks(linkPath, headSymlinks)
      : { resolved: null, traversedLinks: [], escaped: false }
    const stagedRes = inStaged
      ? resolvePathThroughSymlinks(linkPath, stagedSymlinks)
      : { resolved: null, traversedLinks: [], escaped: false }
    return { linkPath, inHead, inStaged, headRes, stagedRes }
  })

  // 1. Fail closed on any symlink whose chain exceeds MAX_SYMLINK_EXPANSIONS or escapes repo root,
  //    and inspect any symlink whose target or intermediate chain changed.
  for (const { linkPath, headRes, stagedRes } of linkInfos) {
    if (headRes.escaped || stagedRes.escaped) {
      addAlias({
        effectivePath: linkPath,
        beforeTargetPath: headRes.resolved,
        afterTargetPath: stagedRes.resolved,
        targetPath: normalizedChanged[0] ?? linkPath,
        escaped: true,
        ...(headRes.limitExceeded || stagedRes.limitExceeded ? { truncated: true } : {}),
      })
    }
    const touchedIntermediate = [...headRes.traversedLinks, ...stagedRes.traversedLinks]
      .find(l => changedSet.has(l))
    const linkTargetChanged = touchedIntermediate !== undefined
      || headRes.resolved !== stagedRes.resolved
      || headRes.escaped !== stagedRes.escaped
    if (linkTargetChanged) {
      const triggerPath = touchedIntermediate ?? stagedRes.resolved ?? headRes.resolved ?? linkPath
      addAlias({
        effectivePath: linkPath,
        beforeTargetPath: headRes.resolved,
        afterTargetPath: stagedRes.resolved,
        targetPath: triggerPath,
        escaped: headRes.escaped || stagedRes.escaped,
      })
      const collectDescendantSuffixes = (
        baseDir: string,
        symlinks: ReadonlyMap<string, string>,
        treePaths: readonly string[],
      ): { suffixes: string[], limitExceeded: boolean } => {
        const suffixes: string[] = []
        const queue: Array<{ dir: string, suffixPrefix: string }> = [{ dir: baseDir, suffixPrefix: '' }]
        const visitedDirs = new Set<string>([baseDir])
        let expansions = 0
        let limitExceeded = false
        while (queue.length > 0) {
          const { dir, suffixPrefix } = queue.shift()!
          const prefix = dir ? `${dir}/` : ''
          for (const treePath of treePaths) {
            const matches = prefix === ''
              ? treePath !== linkPath && !treePath.startsWith(`${linkPath}/`)
              : treePath.startsWith(prefix)
            if (!matches)
              continue
            const rel = prefix === '' ? treePath : treePath.slice(prefix.length)
            const fullSuffix = `${suffixPrefix}/${rel}`
            suffixes.push(fullSuffix)
            if (symlinks.has(treePath)) {
              const nested = resolvePathThroughSymlinks(treePath, symlinks)
              if (nested.escaped) {
                limitExceeded = true
              }
              else if (nested.resolved !== null && !visitedDirs.has(nested.resolved)) {
                if (expansions >= MAX_SYMLINK_EXPANSIONS) {
                  limitExceeded = true
                }
                else {
                  visitedDirs.add(nested.resolved)
                  expansions++
                  queue.push({ dir: nested.resolved, suffixPrefix: fullSuffix })
                }
              }
            }
          }
        }
        return { suffixes, limitExceeded }
      }
      const descendantSuffixes = new Set<string>()
      let descendantLimitExceeded = false
      if (headRes.resolved !== null) {
        const res = collectDescendantSuffixes(headRes.resolved, headSymlinks, normalizedHeadTree)
        for (const suffix of res.suffixes)
          descendantSuffixes.add(suffix)
        if (res.limitExceeded)
          descendantLimitExceeded = true
      }
      if (stagedRes.resolved !== null) {
        const res = collectDescendantSuffixes(stagedRes.resolved, stagedSymlinks, normalizedStagedTree)
        for (const suffix of res.suffixes)
          descendantSuffixes.add(suffix)
        if (res.limitExceeded)
          descendantLimitExceeded = true
      }
      if (descendantLimitExceeded) {
        addAlias({
          effectivePath: linkPath,
          beforeTargetPath: headRes.resolved,
          afterTargetPath: stagedRes.resolved,
          targetPath: triggerPath,
          escaped: true,
          truncated: true,
        })
      }
      for (const suffix of descendantSuffixes) {
        const effectiveDescendant = `${linkPath}${suffix}`
        const headEff = headRes.resolved !== null
          ? resolvePathThroughSymlinks(effectiveDescendant, headSymlinks)
          : { resolved: null, traversedLinks: [], escaped: false }
        const stagedEff = stagedRes.resolved !== null
          ? resolvePathThroughSymlinks(effectiveDescendant, stagedSymlinks)
          : { resolved: null, traversedLinks: [], escaped: false }
        addAlias({
          effectivePath: effectiveDescendant,
          beforeTargetPath: headEff.resolved,
          afterTargetPath: stagedEff.resolved,
          targetPath: triggerPath,
          escaped: headRes.escaped || stagedRes.escaped || headEff.escaped || stagedEff.escaped || descendantLimitExceeded,
        })
      }
    }
  }

  // 2. Propagate changed paths (and any logical paths already emitted in pass 1) upward through
  //    all directory/file symlinks to fixed point so nested unchanged directory symlinks
  //    (e.g. `.github -> dirA`, `dirA/workflows -> ../dirB`, edit `dirB/ci.yml`) still resolve
  //    back to the outer protected/guarded logical path.
  const propagatedTargets = new Map<string, string>()
  for (const p of normalizedChanged)
    propagatedTargets.set(p, p)
  for (const alias of results) {
    if (!propagatedTargets.has(alias.effectivePath))
      propagatedTargets.set(alias.effectivePath, alias.targetPath)
  }
  const MAX_PROPAGATION_ROUNDS = MAX_SYMLINK_EXPANSIONS
  const MAX_PROPAGATED_PATHS = 4096
  let propagationTruncated = false
  for (let round = 0; round < MAX_PROPAGATION_ROUNDS; round++) {
    let addedAny = false
    const frontier = [...propagatedTargets.entries()]
    for (const { linkPath, headRes, stagedRes } of linkInfos) {
      const candidateTargets = new Set<string>()
      if (headRes.resolved !== null)
        candidateTargets.add(headRes.resolved)
      if (stagedRes.resolved !== null)
        candidateTargets.add(stagedRes.resolved)
      for (const resolvedTarget of candidateTargets) {
        const targetPrefix = resolvedTarget ? `${resolvedTarget}/` : ''
        for (const [candidatePath, triggerPath] of frontier) {
          let effectivePath: string | null = null
          if (resolvedTarget !== '' && candidatePath === resolvedTarget) {
            effectivePath = linkPath
          }
          else if (
            targetPrefix === ''
              ? (candidatePath !== linkPath && !candidatePath.startsWith(`${linkPath}/`))
              : candidatePath.startsWith(targetPrefix)
          ) {
            const suffix = targetPrefix === '' ? `/${candidatePath}` : candidatePath.slice(resolvedTarget.length)
            effectivePath = `${linkPath}${suffix}`
          }
          if (effectivePath === null)
            continue
          const headEff = headRes.resolved !== null
            ? resolvePathThroughSymlinks(effectivePath, headSymlinks)
            : { resolved: null, traversedLinks: [], escaped: false }
          const stagedEff = stagedRes.resolved !== null
            ? resolvePathThroughSymlinks(effectivePath, stagedSymlinks)
            : { resolved: null, traversedLinks: [], escaped: false }
          addAlias({
            effectivePath,
            beforeTargetPath: headEff.resolved,
            afterTargetPath: stagedEff.resolved,
            targetPath: triggerPath,
            escaped: headRes.escaped || stagedRes.escaped || headEff.escaped || stagedEff.escaped,
          })
          if (!propagatedTargets.has(effectivePath)) {
            if (propagatedTargets.size < MAX_PROPAGATED_PATHS) {
              propagatedTargets.set(effectivePath, triggerPath)
              addedAny = true
            }
            else {
              propagationTruncated = true
            }
          }
        }
      }
    }
    if (!addedAny)
      break
    if (round === MAX_PROPAGATION_ROUNDS - 1)
      propagationTruncated = true
  }
  if (propagationTruncated) {
    for (const { linkPath, headRes, stagedRes } of linkInfos) {
      addAlias({
        effectivePath: linkPath,
        beforeTargetPath: headRes.resolved,
        afterTargetPath: stagedRes.resolved,
        targetPath: normalizedChanged[0] ?? linkPath,
        escaped: true,
        truncated: true,
      })
    }
  }
  return results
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
      return checkNpmLockfileChange(filePath, before, after, options)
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
