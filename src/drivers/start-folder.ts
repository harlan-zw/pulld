import type { Result, TaskFailure } from '../types.ts'
import type { DriverRunContext } from './types.ts'
import { readdirSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { closeFiles } from '../closed-files.ts'
import { findRealProgram } from '../real-program.ts'
import { collectPermittedToolRoBinds, DOCKER_GUEST_WORKSPACE_DIR, findProgram, packageFolder, resolveLinkedProgram } from '../sandbox.ts'
import { err, ok } from '../types.ts'

/*
 * OpenCode and Antigravity treat the folder where they start as their own project.
 * An untrusted job starts them in a folder that holds only our files, so the repository is only something that they read.
 */

interface StartCommand {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

/** A folder on this machine. An agent can use the real path of a linked folder, such as /private/tmp on macOS. */
function hostFolders(folder: string): string[] {
  try {
    return [...new Set([folder, realpathSync(folder)])]
  }
  catch {
    return [folder]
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
    : `\n\n## Project Folder\nThe project is in \`${projectFolders(ctx)[0]}\`. You start in another folder. Use absolute paths to read or search the project. Paths in these instructions, and paths in your answer, are relative to the project.`
}

/** Makes paths in an answer relative to the project, because reviews and patches expect that. */
export function relativeToProject(ctx: DriverRunContext, text: string): string {
  if (ctx.trustTier === 'trusted')
    return text
  return projectFolders(ctx)
    .sort((a, b) => b.length - a.length)
    .reduce((out, folder) => out.replaceAll(`${folder}/`, ''), text)
}

/**
 * Lets an OpenCode job that only reads open the project, and no other folder outside its start folder.
 * A review of a trusted change also reads the skills of the operator. OpenCode uses the last rule that matches.
 */
export function readOnlyProjectRule(ctx: DriverRunContext): Record<string, 'allow' | 'deny'> {
  // The Docker sandbox translates paths in the environment, so these stay host paths.
  const folders = [ctx.sandbox.workspaceDir, ...(ctx.job.trustTier === 'trusted' ? [join(ctx.sandbox.agentConfigDir, 'skills')] : [])]
  const allowed = folders.flatMap(hostFolders).flatMap(folder => [folder, `${folder}/*`])
  return { '*': 'deny', ...Object.fromEntries(allowed.map(path => [path, 'allow'] as const)) }
}

/** The home folder holds logins, so a job must not read it. A project inside the home folder stays readable. */
export function privateFolders(ctx: DriverRunContext, home: string | undefined): string[] {
  const folder = home?.trim()
  if (!folder || !isAbsolute(folder))
    return []
  const homes = hostFolders(resolve(folder))
  const isInside = hostFolders(ctx.sandbox.workspaceDir).some(project => homes.some(path => `${project}/`.startsWith(path === '/' ? path : `${path}/`)))
  return isInside ? [] : homes
}

export function startFolder(ctx: DriverRunContext): string {
  return join(ctx.sandbox.agentConfigDir, 'start')
}

/**
 * Without a sandbox around it, an untrusted job gets a home folder that has no settings.
 * The folders of the program stay where they are, or move too when this job may not use a login.
 */
export function separateHome(ctx: DriverRunContext, env: Record<string, string>): Record<string, string> {
  const home = env.HOME?.trim() || homedir()
  if (ctx.trustTier === 'trusted' || ctx.sandbox.wrapCommand)
    return {}
  // OpenCode starts programs from its cache, so a job without a login also leaves nothing there for the next one.
  const folders = (parent: string) => ({
    XDG_DATA_HOME: join(parent, '.local/share'),
    XDG_STATE_HOME: join(parent, '.local/state'),
    XDG_CACHE_HOME: join(parent, '.cache'),
  })
  return {
    ...folders(home),
    ...env,
    ...(ctx.withoutLogin ? folders(startFolder(ctx)) : {}),
    HOME: startFolder(ctx),
    XDG_CONFIG_HOME: join(startFolder(ctx), '.config'),
  }
}

/**
 * Starts a program with all other files closed. It keeps what it needs to start: the program folders of this person,
 * its own files, and the certificates that the settings name. `login` is the only login that it may see.
 */
export async function closeOtherFiles(
  ctx: DriverRunContext,
  command: string,
  args: string[],
  env: Record<string, string>,
  { login, guardNodePath, write, outsideEnv = env }: {
    login?: string
    guardNodePath?: string
    write: readonly string[]
    /** The settings before this job got a home folder of its own. */
    outsideEnv?: Record<string, string>
  },
): Promise<{ command: string, args: string[] }> {
  const { workspaceDir, agentConfigDir } = ctx.sandbox
  const program = findProgram(command, env.PATH)
  const real = program ? await findRealProgram(program, outsideEnv) : undefined
  return closeFiles({
    run: [
      // A program folder that surrounds the project or a login stays closed.
      ...collectPermittedToolRoBinds(env, [], [workspaceDir, agentConfigDir, ...write, ...(login ? [login] : [])]),
      ...(program ? [resolveLinkedProgram(program)?.files ?? program] : []),
      ...(real ? [packageFolder(real.file) ?? real.file] : []),
      ...(guardNodePath ? [guardNodePath] : []),
    ],
    read: [workspaceDir, agentConfigDir, ...[login, env.NODE_EXTRA_CA_CERTS, env.SSL_CERT_FILE].filter(path => path !== undefined), ...listCertificates(env.SSL_CERT_DIR)],
    write,
    // Keep a start script when it works, because a person can set something in it.
  }, real?.needsHome ? real.file : command, args)
}

/** A folder with certificates often holds only links to files in another folder. */
function listCertificates(folder: string | undefined): string[] {
  if (!folder)
    return []
  try {
    return [folder, ...readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isSymbolicLink()).map(entry => join(folder, entry.name))]
  }
  catch {
    // Nobody can read this folder, so the program cannot use it either.
    return []
  }
}

export async function prepareStart(
  ctx: DriverRunContext,
  command: string,
  args: string[],
  env: Record<string, string>,
  ownFiles: Record<string, string> = {},
  /** Folders that the program writes to, also when all other files are closed. */
  ownFolders: string[] = [],
  outsideEnv = env,
): Promise<Result<StartCommand, TaskFailure>> {
  const { workspaceDir, wrapCommand } = ctx.sandbox
  if (ctx.trustTier === 'trusted')
    return ok({ ...(wrapCommand?.(command, args, env) ?? { command, args, env }), cwd: workspaceDir })

  // The agent cannot write to its config folder in a sandbox, so this folder keeps only our files.
  const startDir = startFolder(ctx)
  const prepare = async (): Promise<void> => {
    await mkdir(startDir, { recursive: true, mode: 0o700 })
    for (const [path, content] of Object.entries(ownFiles)) {
      await mkdir(dirname(join(startDir, path)), { recursive: true, mode: 0o700 })
      await writeFile(join(startDir, path), content, { mode: 0o600 })
    }
  }
  const made = await prepare().then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to create the start folder: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (made._tag === 'Err')
    return made
  if (ctx.sandbox.closesFiles) {
    const tmp = join(startDir, 'tmp')
    await Promise.all([tmp, ...ownFolders].map(folder => mkdir(folder, { recursive: true, mode: 0o700 })))
    return ok({ ...await closeOtherFiles(ctx, command, args, env, { write: [startDir, ...ownFolders], outsideEnv }), env: { ...env, TMPDIR: tmp }, cwd: startDir })
  }
  if (!wrapCommand)
    return ok({ command, args, env, cwd: startDir })
  // Each sandbox enters the project before it starts a command, so leave it again.
  const wrapped = wrapCommand('sh', ['-c', 'cd "$1" && shift && exec "$@"', 'sh', startDir, command, ...args], env)
  return ok({ ...wrapped, cwd: workspaceDir })
}
