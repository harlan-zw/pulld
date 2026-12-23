import type { Result, TaskFailure } from '../types.ts'
import type { DriverRunContext } from './types.ts'
import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DOCKER_GUEST_WORKSPACE_DIR } from '../sandbox.ts'
import { err, ok } from '../types.ts'

/*
 * OpenCode and Antigravity treat the folder where they start as their own project.
 * An untrusted job starts them in an empty folder, so the repository is only something that they read.
 */

interface StartCommand {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

/** The project folder on this machine. An agent can use the real path of a linked folder, such as /private/tmp on macOS. */
function hostFolders(workspaceDir: string): string[] {
  try {
    return [...new Set([workspaceDir, realpathSync(workspaceDir)])]
  }
  catch {
    return [workspaceDir]
  }
}

/** The project folder as the agent sees it. A Docker image has its own place for it, and its own `node`. */
function projectFolders({ sandbox }: DriverRunContext): string[] {
  return sandbox.guardNodePath === 'node' ? [DOCKER_GUEST_WORKSPACE_DIR] : hostFolders(sandbox.workspaceDir)
}

/** Says where the project is. A trusted job starts in the project, so it needs no note. */
export function describeProjectFolder(ctx: DriverRunContext): string {
  return ctx.trustTier === 'trusted'
    ? ''
    : `\n\n## Project Folder\nThe project is in \`${projectFolders(ctx)[0]}\`. You start in another folder, which is empty. Use absolute paths to read or search the project. Paths in these instructions, and paths in your answer, are relative to the project.`
}

/** Makes paths in an answer relative to the project, because reviews and patches expect that. */
export function relativeToProject(ctx: DriverRunContext, text: string): string {
  if (ctx.trustTier === 'trusted')
    return text
  return projectFolders(ctx)
    .sort((a, b) => b.length - a.length)
    .reduce((out, folder) => out.replaceAll(`${folder}/`, ''), text)
}

/** Lets an untrusted OpenCode job read the project, and no other folder outside its start folder. OpenCode uses the last rule that matches. */
export function readOnlyProjectRule(ctx: DriverRunContext): Record<string, 'allow' | 'deny'> {
  // The Docker sandbox translates paths in the environment, so these stay host paths.
  const allowed = hostFolders(ctx.sandbox.workspaceDir).flatMap(folder => [folder, `${folder}/*`])
  return { '*': 'deny', ...Object.fromEntries(allowed.map(path => [path, 'allow'] as const)) }
}

export async function prepareStart(
  ctx: DriverRunContext,
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<Result<StartCommand, TaskFailure>> {
  const { workspaceDir, agentConfigDir, wrapCommand } = ctx.sandbox
  if (ctx.trustTier === 'trusted')
    return ok({ ...(wrapCommand?.(command, args, env) ?? { command, args, env }), cwd: workspaceDir })

  // The agent cannot write to its config folder in a sandbox, so this folder stays empty.
  const startDir = join(agentConfigDir, 'start')
  const made = await mkdir(startDir, { recursive: true, mode: 0o700 }).then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to create an empty start folder: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (made._tag === 'Err')
    return made
  if (!wrapCommand)
    return ok({ command, args, env, cwd: startDir })
  // Each sandbox enters the project before it starts a command, so leave it again.
  const wrapped = wrapCommand('sh', ['-c', 'cd "$1" && shift && exec "$@"', 'sh', startDir, command, ...args], env)
  return ok({ ...wrapped, cwd: workspaceDir })
}
