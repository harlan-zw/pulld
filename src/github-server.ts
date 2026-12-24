import process from 'node:process'

const ENTERPRISE_TOKENS = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/** What GitHub CLI may use for one server. */
export interface GitHubCliLogin {
  env: NodeJS.ProcessEnv
  /** The enterprise token that we left out, because the person did not say which server it is for. */
  unusedToken?: string
}

/**
 * GitHub CLI has one enterprise token for every server. It belongs to the server that the person chose: the one in
 * GH_HOST, or without that, the one in an address that they typed. The address of the checkout is no such choice.
 * A login that GitHub CLI stored names its own server, so that one always works.
 */
export function readGitHubCliLogin(server: string | undefined, isTyped: boolean): GitHubCliLogin {
  const unusedToken = ENTERPRISE_TOKENS.find(name => process.env[name])
  // GitHub's own servers have another token, so they never get this one.
  const isGitHub = server === 'github.com' || server?.endsWith('.ghe.com')
  const chosen = process.env.GH_HOST?.trim().toLowerCase()
  if (!unusedToken || !server || isGitHub || server === chosen || (isTyped && (!chosen || chosen === 'github.com')))
    return { env: process.env }
  return { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !ENTERPRISE_TOKENS.includes(name))), unusedToken }
}
