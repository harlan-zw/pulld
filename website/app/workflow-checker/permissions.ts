import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { isMapping } from './workflow.ts'

export type Permissions = { kind: 'unset' } | { kind: 'all', access: 'write' | 'read' } | { kind: 'listed', scopes: Record<string, string> }

export function permissionsOf(workflow: Workflow, job: Mapping): Permissions {
  const value = job.permissions ?? workflow.root.permissions
  if (value === undefined || value === null)
    return { kind: 'unset' }
  if (value === 'write-all' || value === 'read-all')
    return { kind: 'all', access: value === 'write-all' ? 'write' : 'read' }
  return { kind: 'listed', scopes: isMapping(value) ? Object.fromEntries(Object.entries(value).map(([scope, access]) => [scope, String(access)])) : {} }
}

export function accessTo(permissions: Permissions, scope: string): string {
  if (permissions.kind === 'all')
    return permissions.access
  // GitHub never gives `id-token` unless the file asks for it.
  return permissions.kind === 'unset' ? (scope === 'id-token' ? 'none' : 'default') : permissions.scopes[scope] ?? 'none'
}

/** Without a `github_token`, Claude logs in to GitHub as the Claude app. */
export function usesClaudeApp(claude: ClaudeStep): boolean {
  return claude.kind === 'action' && !claude.inputs.github_token?.trim()
}

export function needsIdToken(workflow: Workflow, claude: ClaudeStep): boolean {
  return usesClaudeApp(claude) && accessTo(permissionsOf(workflow, claude.job), 'id-token') !== 'write'
}
