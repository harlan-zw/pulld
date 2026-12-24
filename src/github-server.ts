import process from 'node:process'

const ENTERPRISE_TOKENS = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/** What GitHub CLI may use for one server. */
export interface GitHubCliLogin {
  env: NodeJS.ProcessEnv
  /** The enterprise token that we left out, because the person did not say which server it is for. */
  unusedToken?: string
}

const readChosenServer = (): string | undefined => process.env.GH_HOST?.trim().toLowerCase()

/** GitHub's own servers, and the company server that the person chose in GH_HOST. */
export function isGitHubServer(server: string): boolean {
  return server === 'github.com' || server.endsWith('.ghe.com') || server === readChosenServer()
}

/**
 * GitHub CLI has one enterprise token for every server. It belongs to the server that the person chose: the one in
 * GH_HOST, or without that, the one in an address that they typed. The address of the checkout is no such choice.
 * A login that GitHub CLI stored names its own server, so that one always works.
 */
export function readGitHubCliLogin(server: string | undefined, isTyped: boolean): GitHubCliLogin {
  const unusedToken = ENTERPRISE_TOKENS.find(name => process.env[name])
  const chosen = readChosenServer()
  // GitHub's own servers have another token, so they never get this one.
  if (!unusedToken || !server || isGitHubServer(server) || (isTyped && (!chosen || chosen === 'github.com')))
    return { env: process.env }
  return { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !ENTERPRISE_TOKENS.includes(name))), unusedToken }
}
